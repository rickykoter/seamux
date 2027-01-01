// A chat pane's state, made from its relay's lines (seamux-app chat_app.rs
// passes them through as the relay sends them): {op:"hello"}, then
// {op:"event",event} in seq order, and {op:"relay_gone"} when the relay
// closes. The events are crew-core's chat::model (model.rs Body). A pure
// module: chat.ts draws it, chat_probe.ts tests it against the recorded
// sessions' golden events.

/** One event, as model.rs serializes it: its seq, its kind, and that
 *  kind's fields. */
export type Ev = { seq: number; kind: string; [k: string]: unknown };

/** A line from the relay. */
export type ModelOption = { id: string; name: string };

export type Line =
  | { op: "hello"; next_seq: number; protocol?: number; replay_from?: number; started?: number; session_id?: string | null; pending?: Ev[]; queue?: Queued[]; running?: boolean; effort?: string | null; models?: ModelOption[]; efforts?: string[]; remote?: Partial<Remote> | null; band?: unknown; asleep?: number | null }
  | { op: "event"; event: Ev }
  | { op: "relay_gone" }
  /** A mod filled the composer (chat_band): never part of a replay. */
  | { op: "prompt_fill"; text: string; mode?: string }
  | { op: string; [k: string]: unknown };

/** A message waiting for the running turn (held: a Stop holds it until
 *  the person sends or cancels it). */
/** An image that went with a message, as the relay names it (chat turns). */
export type ImageMeta = { media_type: string; size: number; name?: string };
export type Queued = { id: string; text: string; held: boolean; sender?: unknown; images?: ImageMeta[] };

/** A tool call's card: what it was asked, what came back, and what a hook
 *  or a subagent said about it. A subagent's own steps are its children. */
export type Tool = {
  k: "tool";
  key: string;
  id: string;
  name: string;
  input: Record<string, unknown>;
  result: { text: string; error: boolean } | null;
  /** A hook refused it (PreToolUse and kin), or Claude Code itself did
   *  without asking: then `by` is its word for what decided (refuser). */
  hook: { decision: string; reason: string; raw: string; by?: string } | null;
  /** A subagent's or background task's state, from its task events. */
  task: Task | null;
  children: Item[];
  /** Its turn ended before a result came (a Stop, a failed turn). */
  ended: boolean;
  /** When Claude wrote the call, and its result (ms since the epoch), from
   *  the events' `at`; absent on an older relay. */
  at?: number;
  doneAt?: number;
  /** The assistant message the call was in: calls Claude made together. */
  message?: string;
  /** How long it had run by Claude's own count, at its latest tool_progress
   *  line (`s` seconds, said at `at` ms since the epoch; no `at` when the
   *  line carried no time, so nothing is dated by when the page read it). */
  progress?: { s: number; at?: number };
  /** The image it read was shrunk for Claude: its size, and the size shown. */
  image?: ImageSize;
};

/** An image's pixels, and the pixels Claude was shown. */
export type ImageSize = { w: number; h: number; shownW: number; shownH: number };

/** A Workflow run's agent, from task events' workflow progress. */
export type WorkflowAgent = {
  index: number; id: string; label: string; phase: number; phaseTitle: string;
  /** Claude's word: start, progress, done, error. */
  state: string;
  model: string; startedAt?: number; lastAt?: number; durationMs?: number;
  tokens: number; toolCalls: number; lastTool: string; lastSummary: string; result: string; error: string;
};

/** A subagent's or background task's state, from its task events. */
export type Task = {
  status: string;
  description: string;
  summary: string;
  /** local_agent, local_workflow, and kin. */
  type?: string;
  workflowName?: string;
  usage?: { tokens: number; toolUses: number; durationMs: number };
  /** A subagent's last tool; a workflow names its newest agent here. */
  lastTool?: string;
  /** When the task started and ended (ms since the epoch). */
  startedAt?: number;
  end?: number;
  workflow?: { phases: { index: number; title: string }[]; agents: WorkflowAgent[] };
};

/** One entry of the feed, in the order it came. `key` names it for the
 *  page, which redraws only the entries an event changed. */
export type Item =
  | { k: "user"; key: string; id: string; text: string; sender: string; images?: ImageMeta[]; steer?: boolean }
  | { k: "text"; key: string; text: string; done: boolean }
  | { k: "thinking"; key: string; text: string; done: boolean }
  | Tool
  | { k: "hooks"; key: string; chips: { id: string; name: string; event: string; outcome: string }[] }
  | { k: "note"; key: string; text: string }
  | { k: "info"; key: string; content: string; level: string }
  | { k: "compact"; key: string; trigger: string; pre: number; post: number }
  | { k: "card"; key: string; request_id: string; ev: Ev; state: "waiting" | "answered" | "withdrawn"; by: string; answer?: Record<string, unknown> }
  /** A turn that did not complete, or (status "api_error") an API error
   *  Claude stopped retrying: `reason` is its kind, `code` its HTTP status. */
  | { k: "end"; key: string; status: string; reason: string; result: string; code?: number }
  /** A seam in the feed: a new relay took the session up ("Resumed"), or
   *  `text` for the start of a resumed session's earlier turns. */
  | { k: "resumed"; key: string; text?: string }
  /** The relay no longer kept some events between this page's last one and
   *  its replay: the feed skips them. */
  | { k: "gap"; key: string }
  | { k: "raw"; key: string; line: string }
  | Shell
  | Aside
  | ExtItem;

/** A command the person ran from the chat's command mode, in its companion
 *  shell (chat_shell.ts). The relay keeps it (its "shell" events); a relay
 *  from before them leaves it to the page (`local`). `out` is its output's
 *  tail once it ended, `more` the lines cut above that. */
export type Shell = {
  k: "shell";
  key: string;
  id: string;
  cmd: string;
  cwd: string;
  state: "run" | "done" | "lost";
  code: number | null;
  out: string;
  more: number;
  ms: number;
  local?: boolean;
};

/** A side question the person asked the Bosun with `/btw` (chat_aside.ts).
 *  The relay keeps it (its "aside" events); a relay from before them leaves
 *  it to the page (`local`). Claude never sees it. `state` is "asking",
 *  then "answered" (with the Bosun's `answer` and `sources`) or "failed"
 *  (with `why`). */
export type Aside = {
  k: "aside";
  key: string;
  id: string;
  question: string;
  state: "asking" | "answered" | "failed";
  answer: string;
  sources: { kind: string; ref: string; label: string }[];
  why: string;
  local?: boolean;
};

/** An entry an extension draws (chat.ts's ChatExt): its kind and the events
 *  it was made from. A turn's snapshots (checkpoint) are one, placed when
 *  the turn's after snapshot comes, so it sits below the turn. */
export type ExtItem = { k: "ext"; key: string; kind: string; evs: Ev[] };

export type Command = { name: string; description?: string; argument_hint?: string; kind?: string };

/** Remote Control: "off", "connecting", "connected" or "failed" (claude's
 *  "ready" counts as connecting, "policy_disabled" as failed), the
 *  claude.ai link once known, and why it failed. */
export type Remote = { state: string; url: string; detail: string };

export type Chat = {
  items: Item[];
  /** The highest seq applied: a replay or a second attach skips the rest. */
  last: number;
  session: string;
  model: string;
  mode: string;
  /** The mode Claude started in: the pill keeps auto when it was that. */
  firstMode: string;
  /** The effort level claude runs at, from the relay's hello (chat turns); "" unknown. */
  effort: string;
  /** Models advertised by an ACP relay (hello.models); empty for Claude (uses PILL_MODELS). */
  models: ModelOption[];
  /** Effort levels advertised by an ACP relay (hello.efforts); empty for Claude (uses EFFORTS). */
  efforts: string[];
  cwd: string;
  version: string;
  commands: Command[];
  slash: string[];
  terminalOnly: string[];
  /** A turn runs: what is sent now waits in the queue. */
  running: boolean;
  /** What the session is doing ("requesting", "compacting"), or "". */
  status: string;
  /** While status is a retry: what Claude waits on ("Waiting for API
   *  response", "API overloaded"), or "" when the retry did not say. */
  retryWhy: string;
  /** The text of the API error this turn already drew, or null: an end
   *  that fails with the same error needs no second line. */
  apiError: string | null;
  /** How the last turn that ended with this page watching did: whether it
   *  ended well, and how long it took in ms (0 unknown). Null before one
   *  has, and after one a replay brought: that turn is not news. */
  lastEnd: { ok: boolean; ms: number } | null;
  /** The seq events are live from (the hello's next_seq): below it, a replay. */
  liveFrom: number;
  /** The plugins' status lines, by plugin. */
  lines: Record<string, string>;
  /** The permission and question cards still waiting, by request id. */
  pending: Map<string, Ev>;
  queue: Queued[];
  /** The relay closed: the chat has no claude until it is resumed. */
  gone: boolean;
  /** Asleep since (ms since the epoch): its claude is stopped until the
   *  next message. null while awake. */
  asleep: number | null;
  /** The relay's socket protocol, from its hello (0 before one). */
  protocol: number;
  /** Remote Control, from the hello and remote events. */
  remote: Remote;
  /** The attached relay's start time, from its hello (0 before one). */
  started: number;
  /** The last turn's usage, for the composer's line. */
  usage: { input: number; output: number; cost: number; context: number; window: number } | null;
  /** Background tasks still running. */
  background: number;
  /** Those of them that are not agents or workflows: a server, a watcher. */
  shells: number;
  /** Each task's tool call, by task id: a later task event may carry only
   *  the task's id. */
  tasks: Record<string, string>;
  /** Every entry by key, with the top-level entry it sits in: a lookup per
   *  event, not a walk of the feed. */
  index: Map<string, { it: Item; top: string }>;
  /** Keys of the tool calls still waiting for a result: a turn's end reads
   *  these, not the whole index. */
  open: Set<string>;
  /** The hooks row each hook's chip sits in, by hook id. */
  hookRows: Map<string, string>;
  /** The call whose result came last, by the subagent call it ran in ("" the
   *  main thread): the line about an image's size follows its result. */
  lastResult: Map<string, string>;
  /** Numbers the entries that have no id of their own. A relay's seq would
   *  not do: a resumed relay numbers from 0 again. */
  serial: number;
  /** A turn's before snapshot, kept until its after one places the entry,
   *  by turn. */
  extHeld: Map<string, Ev>;
  /** A turn ended: the next top-level turn entry starts a new turn unit even
   *  without a user bubble (e.g. a subagent follow-up). */
  turnClosed: boolean;
  /** Keys of non-user entries that started a new turn after a turn_end. */
  turnBreaks: Set<string>;
  /** Inside a resumed session's earlier turns (history bounds) that this
   *  page already shows: they are skipped. */
  skipping: boolean;
  /** The band above the composer as a mod draws it now (Claude Code's
   *  render tree, chat_band.ts), or null when it is empty. */
  band: object | null;
};

export function fresh(): Chat {
  return {
    items: [], last: -1, session: "", model: "", mode: "", firstMode: "", effort: "", models: [], efforts: [], cwd: "", version: "",
    commands: [], slash: [], terminalOnly: [], running: false, status: "", retryWhy: "", apiError: null, lastEnd: null, liveFrom: 0, lines: {},
    pending: new Map(), queue: [], gone: false, asleep: null, protocol: 0, remote: { state: "off", url: "", detail: "" }, started: 0, usage: null, background: 0, shells: 0, tasks: {},
    index: new Map(), open: new Set(), hookRows: new Map(), lastResult: new Map(), serial: 0, extHeld: new Map(),
    turnClosed: false, turnBreaks: new Set(), skipping: false, band: null,
  };
}

/** The relay protocol this page speaks (crew-core chat::relay::PROTOCOL). */
export const RELAY_PROTOCOL = 3;

/** Whether the chat's relay is older than this page: it is offered a
 *  restart, once Claude is idle and no card waits. */
export function oldRelay(c: Chat): boolean {
  return !c.gone && c.protocol > 0 && c.protocol < RELAY_PROTOCOL;
}

/** The status row's words for a chat asleep since `at`: the time today,
 *  the weekday within a week, else the date. */
export function sleepWords(at: number, now: number, tz?: string): string {
  const d = new Date(at);
  const day = (t: number) => new Date(t).toLocaleDateString("en-CA", { timeZone: tz });
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", timeZone: tz });
  const when =
    day(at) === day(now) ? time
    : now - at < 6 * 86_400_000 ? `${d.toLocaleDateString("en-GB", { weekday: "short", timeZone: tz })} ${time}`
    : d.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: tz });
  return `Asleep since ${when} · send to wake`;
}

/** Whether a restart (or a hand-over) can go now with nothing lost. */
export function settled(c: Chat): boolean {
  return !c.running && c.pending.size === 0;
}

const str = (v: unknown): string => (typeof v === "string" ? v : "");
/** A band's render tree, or null: only an object is a tree. */
const bandTree = (v: unknown): object | null => (v && typeof v === "object" && !Array.isArray(v) ? v : null);
const num = (v: unknown): number => (typeof v === "number" ? v : 0);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** Who sent a message, in a word: a sender's name, else "you". */
export function senderName(sender: unknown): string {
  if (typeof sender === "string" && sender) return sender;
  const n = str(obj(sender).name);
  return n || "you";
}

function findTool(c: Chat, id: string): Tool | null {
  const it = c.index.get(`tool:${id}`)?.it;
  return it?.k === "tool" ? it : null;
}

function findKey<T extends Item["k"]>(c: Chat, k: T, key: string): Extract<Item, { k: T }> | null {
  const it = c.index.get(key)?.it;
  return it?.k === k ? (it as Extract<Item, { k: T }>) : null;
}

/** The top-level entry an entry sits in (itself at the top), for the page
 *  to redraw. */
function topOf(c: Chat, key: string): string {
  return c.index.get(key)?.top ?? key;
}

/** Put an entry in the feed, or among the children of the subagent call it
 *  belongs to (its parent tool use id), and index it. Answers the key of
 *  the top-level entry to redraw. */
function place(c: Chat, it: Item, parent?: unknown): string {
  const p = str(parent);
  const owner = p ? c.index.get(`tool:${p}`) : undefined;
  if (owner && owner.it.k === "tool") owner.it.children.push(it);
  else {
    // A new top-level turn entry after a completed turn starts a new turn unit
    // even when no user message preceded it (a subagent follow-up, say).
    // Checkpoints, end lines and feed separators stay outside that boundary.
    if (it.k === "user" || it.k === "resumed" || it.k === "gap" || it.k === "compact") c.turnClosed = false;
    else if (c.turnClosed && it.k !== "ext" && it.k !== "end" && it.k !== "info") {
      if (c.items.length) c.turnBreaks.add(it.key);
      c.turnClosed = false;
    }
    c.items.push(it);
  }
  const top = owner && owner.it.k === "tool" ? owner.top : it.key;
  c.index.set(it.key, { it, top });
  return top;
}

/** A command-mode run starting or ending, from the relay's event. */
function shellEvent(c: Chat, e: Ev, ch: Change): void {
  const state = str(e.state) === "done" || str(e.state) === "lost" ? (str(e.state) as "done" | "lost") : "run";
  const key = `shell:${str(e.id)}`;
  const had = c.index.get(key)?.it;
  if (had && had.k === "shell") {
    had.state = state;
    if (str(e.cmd)) had.cmd = str(e.cmd);
    if (state !== "run") {
      had.code = typeof e.code === "number" ? e.code : null;
      had.out = str(e.out);
      had.more = num(e.more);
      had.ms = num(e.ms);
    }
    ch.items.add(topOf(c, key));
    return;
  }
  const it: Shell = { k: "shell", key, id: str(e.id), cmd: str(e.cmd), cwd: str(e.cwd), state, code: typeof e.code === "number" ? e.code : null, out: str(e.out), more: num(e.more), ms: num(e.ms) };
  ch.items.add(place(c, it));
}

/** A run the page keeps itself (its relay has no shell events): placed at
 *  the feed's end when it starts, then updated in place. Answers the key
 *  to redraw. */
export function localShell(c: Chat, it: Omit<Shell, "k" | "key" | "local">): string {
  const key = `shell:${it.id}`;
  const had = c.index.get(key)?.it;
  if (had && had.k === "shell") {
    Object.assign(had, it);
    return topOf(c, key);
  }
  return place(c, { ...it, k: "shell", key, local: true });
}

/** The sources in an aside event, as the Bosun logged them. */
function asideSources(v: unknown): Aside["sources"] {
  if (!Array.isArray(v)) return [];
  return v
    .filter((s): s is Record<string, unknown> => !!s && typeof s === "object")
    .map((s) => ({ kind: str(s.kind), ref: str(s.ref), label: str(s.label) }))
    .filter((s) => s.ref);
}

function asideState(v: unknown): Aside["state"] {
  return v === "answered" || v === "failed" ? v : "asking";
}

/** A /btw ask being queued or answered, from the relay's event. */
function asideEvent(c: Chat, e: Ev, ch: Change): void {
  const key = `aside:${str(e.id)}`;
  const state = asideState(e.state);
  const had = c.index.get(key)?.it;
  if (had && had.k === "aside") {
    // An answer once in stays: a late "asking" never takes it back.
    if (had.state === "asking" || state !== "asking") {
      had.state = state;
      had.answer = str(e.answer);
      had.sources = asideSources(e.sources);
      had.why = str(e.why);
    }
    ch.items.add(topOf(c, key));
    return;
  }
  const it: Aside = { k: "aside", key, id: str(e.id), question: str(e.question), state, answer: str(e.answer), sources: asideSources(e.sources), why: str(e.why) };
  ch.items.add(place(c, it));
}

/** An ask the page keeps itself (its relay has no aside events): placed
 *  at the feed's end when it is queued, then updated in place. Answers the
 *  key to redraw. */
export function localAside(c: Chat, it: Omit<Aside, "k" | "key" | "local">): string {
  const key = `aside:${it.id}`;
  const had = c.index.get(key)?.it;
  if (had && had.k === "aside") {
    Object.assign(had, it);
    return topOf(c, key);
  }
  return place(c, { ...it, k: "aside", key, local: true });
}

/** How a finished ask reads from its end line ({state, answer, sources, why}). */
export function asideEnd(v: Record<string, unknown>): Pick<Aside, "state" | "answer" | "sources" | "why"> {
  return { state: asideState(v.state), answer: str(v.answer), sources: asideSources(v.sources), why: str(v.why) };
}

/** The calls still waiting for a result never get one now (their turn
 *  ended, or the relay did): they read as stopped. */
function endCalls(c: Chat, ch: Change): void {
  for (const key of c.open) {
    const at = c.index.get(key);
    if (at?.it.k === "tool" && !at.it.result && !at.it.task && !at.it.ended) {
      at.it.ended = true;
      ch.items.add(at.top);
    }
  }
  c.open.clear();
}

/** What one line changed: the keys of the top-level entries to redraw,
 *  and whether the chat's other state (queue, cards, status, settings) did. */
export type Change = { items: Set<string>; state: boolean; reset: boolean };

/** Minimal single-span edit to turn `was` into `next`, or null when equal.
 *  Used to patch a Text node in place (appendData / replaceData) so inner
 *  scroll and selections before the changed tail hold. */
export type TextEdit = { at: number; drop: number; add: string };

export function textEdit(was: string, next: string): TextEdit | null {
  if (was === next) return null;
  let at = 0;
  const lim = Math.min(was.length, next.length);
  while (at < lim && was.charCodeAt(at) === next.charCodeAt(at)) at++;
  // Never split a UTF-16 surrogate pair at the boundary.
  if (at > 0 && was.charCodeAt(at - 1) >= 0xd800 && was.charCodeAt(at - 1) <= 0xdbff) at--;
  let tail = 0;
  while (tail < was.length - at && tail < next.length - at && was.charCodeAt(was.length - 1 - tail) === next.charCodeAt(next.length - 1 - tail)) tail++;
  if (tail > 0 && was.charCodeAt(was.length - tail) >= 0xdc00 && was.charCodeAt(was.length - tail) <= 0xdfff) tail--;
  return { at, drop: was.length - at - tail, add: next.slice(at, next.length - tail) };
}

/** Diff of an ordered list of unique keys (a subagent's child rows): keys to
 *  drop, keys to add, and whether `was` is already a prefix of `want` (so
 *  existing nodes need no moves). */
export type KeyDiff = { drop: string[]; add: string[]; prefix: boolean };

export function keyedDiff(was: readonly string[], want: readonly string[]): KeyDiff {
  const wantSet = new Set(want);
  const wasSet = new Set(was);
  const drop = was.filter((k) => !wantSet.has(k));
  const add = want.filter((k) => !wasSet.has(k));
  const prefix = was.length <= want.length && was.every((k, i) => want[i] === k);
  return { drop, add, prefix };
}

/** Which root DOM shape a tool entry uses: a hook refusal card, a custom
 *  extension card (visual reply), or a folded tool row. */
export type ToolShape = "deny" | "ext" | "fold";

export function toolShape(t: Tool, hasExtCard: boolean): ToolShape {
  if (t.hook && t.hook.decision !== "allow" && t.hook.decision !== "approve") return "deny";
  if (hasExtCard) return "ext";
  return "fold";
}

/** Which layout shape a permission or question card uses. */
export type CardShape = "permission-live" | "permission-settled" | "question-live" | "question-settled";

export function cardShape(it: Extract<Item, { k: "card" }>, gone: boolean): CardShape {
  const live = it.state === "waiting" && !gone;
  if (it.ev.kind === "permission") return live ? "permission-live" : "permission-settled";
  return live ? "question-live" : "question-settled";
}

/** How close to the feed's end a downward scroll must come to resume
 *  following new messages. Small so a gentle upward nudge never re-pins. */
export const REPIN_GAP = 16;

export type ScrollSample = {
  pinned: boolean;
  prevTop: number;
  top: number;
  client: number;
  height: number;
};

/** Next auto-follow state for the chat feed after a scroll event:
 *  - Fits in viewport: always pinned.
 *  - While pinned, any upward scroll away from the bottom unpins immediately,
 *    including small <= 1px cumulative steps; non-upward events (content
 *    growth or shrinking to gap <= 2) stay pinned.
 *  - While unpinned, only downward movement into REPIN_GAP re-pins, so a
 *    queued scroll event from stickToEnd() at top === prevTop never re-pins
 *    after wheel, touch or keydown unpinned. */
export function nextPinned(s: ScrollSample): boolean {
  if (s.height <= s.client + 1) return true;
  const gap = Math.max(0, s.height - (s.top + s.client));
  if (s.pinned) return !(s.top < s.prevTop && gap > 2);
  return s.top > s.prevTop && gap <= REPIN_GAP;
}

/** Where a streaming reply's finished blocks end: the last blank line
 *  outside a code fence whose next line starts a new block (not a list item,
 *  an indented line or a table row, which may still belong to the one
 *  before). Text up to it draws the same whatever comes after. */
export function stableCut(text: string): number {
  let fence = false;
  let cut = 0;
  let at = 0;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    // The fence mdBlocks knows (bosun_model.ts): three backticks only.
    if (/^\s*```/.test(l)) fence = !fence;
    at += l.length + 1;
    const next = lines[i + 1];
    if (!fence && l.trim() === "" && i > 0 && next !== undefined && i + 1 < lines.length - 1 && next.trim() !== "" && !/^\s*([-*+]|\d+[.)])\s|^\s{2,}|^\s*\|/.test(next)) cut = at;
  }
  return Math.min(cut, text.length);
}

/** What an event came from: claude's stream-json line when the relay kept
 *  it, else the event as the relay sent it. */
export function rawOf(e: Ev): string {
  if (typeof e.raw === "string" && e.raw) return e.raw;
  const { raw: _, ...ev } = e;
  return JSON.stringify(ev);
}

/** What a line the relay could not read calls itself: its subtype or type
 *  when it is JSON, for the folded entry's label. */
export function rawName(line: string): string {
  try {
    const v = JSON.parse(line) as unknown;
    if (v && typeof v === "object") {
      const o = v as Record<string, unknown>;
      for (const k of ["subtype", "type"]) if (typeof o[k] === "string" && o[k]) return (o[k] as string).slice(0, 40);
    }
  } catch { /* not JSON */ }
  return "";
}

/** Apply one relay line. A line already seen (its seq at or below `last`)
 *  changes nothing. */
export function apply(c: Chat, line: Line): Change {
  const ch: Change = { items: new Set(), state: false, reset: false };
  if (line.op === "hello") {
    const h = line as Extract<Line, { op: "hello" }>;
    c.protocol = typeof h.protocol === "number" ? h.protocol : 0;
    ch.state = true;
    // A new relay (claude resumed, or the app attached to a restarted chat)
    // numbers from 0 again: keep the feed, mark the seam, and take its
    // events from the start.
    const other = typeof h.started === "number" && c.started > 0 && h.started !== c.started;
    if (typeof h.started === "number") c.started = h.started;
    if (c.gone || other || (c.last >= 0 && h.next_seq <= c.last)) {
      c.last = -1;
      // A skip a cut replay left open: the new relay replays from its start.
      // The same relay re-attached goes on after c.last, so a skip it was in
      // carries on to its end bound.
      c.skipping = false;
      if (c.items.length) ch.items.add(place(c, { k: "resumed", key: `resumed:${c.serial++}` }));
    } else if (c.last >= 0 && typeof h.replay_from === "number" && h.replay_from > c.last + 1) {
      // The same relay, but it dropped events this page never saw: a
      // history end bound may be among them, so a skip ends here too.
      c.skipping = false;
      ch.items.add(place(c, { k: "gap", key: `gap:${c.serial++}` }));
      c.last = h.replay_from - 1;
    }
    c.gone = false;
    c.liveFrom = num(h.next_seq);
    c.asleep = typeof h.asleep === "number" ? h.asleep : null;
    c.running = !!h.running;
    c.effort = typeof h.effort === "string" ? h.effort : "";
    if (Array.isArray(h.models)) {
      c.models = h.models.filter((m): m is ModelOption => !!m && typeof m.id === "string" && typeof m.name === "string");
    }
    if (Array.isArray(h.efforts)) {
      c.efforts = h.efforts.filter((e): e is string => typeof e === "string");
    }
    c.queue = (h.queue ?? []).map((q) => ({ ...q }));
    c.pending = new Map((h.pending ?? []).map((e) => [str(e.request_id), e]));
    // A card still waiting whose event the replay no longer holds: draw it.
    // One the replay will bring is left to it, so it lands in its place.
    const from = typeof h.replay_from === "number" ? h.replay_from : 0;
    for (const [id, e] of c.pending) {
      const replayed = typeof e.seq === "number" && e.seq >= from && e.seq > c.last;
      if (!replayed && !c.index.has(`card:${id}`)) ch.items.add(place(c, { k: "card", key: `card:${id}`, request_id: id, ev: e, state: "waiting", by: "" }));
    }
    if (h.session_id) c.session = h.session_id;
    c.remote = remoteFrom(h.remote ?? null, { state: "off", url: "", detail: "" });
    // The band a mod draws now; a replayed band event after this one is newer.
    c.band = bandTree(h.band);
    ch.state = true;
    return ch;
  }
  if (line.op === "relay_gone") {
    c.gone = true;
    c.asleep = null;
    c.running = false;
    c.band = null;
    c.status = "";
    c.retryWhy = "";
    c.apiError = null;
    c.pending.clear();
    // Nothing from the old claude is live now: calls stop, streaming text
    // ends, waiting cards are withdrawn.
    endCalls(c, ch);
    // A turn claude died in has only its before snapshot: its entry shows
    // that against the worktree as it is now.
    for (const [turn, e] of c.extHeld) ch.items.add(place(c, { k: "ext", key: `ext:checkpoint:${turn}`, kind: "checkpoint", evs: [e] }));
    c.extHeld.clear();
    // Subagents and background tasks ran in that claude: they end with it.
    c.background = 0;
    c.shells = 0;
    for (const { it, top } of c.index.values()) {
      if (it.k === "tool" && it.task && !["completed", "failed", "killed", "stopped"].includes(it.task.status)) {
        it.task.status = "stopped";
        ch.items.add(top);
      }
    }
    for (const { it, top } of c.index.values()) {
      if ((it.k === "text" || it.k === "thinking") && !it.done) {
        it.done = true;
        ch.items.add(top);
      } else if (it.k === "card" && it.state === "waiting") {
        it.state = "withdrawn";
        ch.items.add(top);
      }
    }
    ch.state = true;
    return ch;
  }
  if (line.op !== "event") return ch;
  const e = (line as { event: Ev }).event;
  if (typeof e?.seq !== "number" || e.seq <= c.last) return ch;
  c.last = e.seq;
  // A resumed session's earlier turns this page already shows: skipped.
  if (c.skipping && e.kind !== "history") return ch;
  event(c, e, ch);
  return ch;
}

function event(c: Chat, e: Ev, ch: Change): void {
  const add = (it: Item, parent?: unknown) => ch.items.add(place(c, it, parent));
  const serial = (k: string) => `${k}:${c.serial++}`;
  const touched = (key: string) => ch.items.add(topOf(c, key));
  switch (e.kind) {
    case "init": {
      // A new session id mid-chat: /clear started a fresh session.
      const id = str(e.session_id);
      if (id && c.session && id !== c.session && c.items.length) add({ k: "resumed", key: serial("resumed"), text: "New session · Claude no longer sees the turns above" });
      c.session = id || c.session;
      c.model = str(e.model);
      c.mode = str(e.permission_mode);
      c.firstMode ||= c.mode;
      c.cwd = str(e.cwd);
      c.version = str(e.claude_code_version);
      c.slash = Array.isArray(e.slash_commands) ? (e.slash_commands as string[]) : c.slash;
      c.terminalOnly = Array.isArray(e.terminal_slash_commands) ? (e.terminal_slash_commands as string[]) : c.terminalOnly;
      ch.state = true;
      return;
    }
    case "remote":
      c.remote = remoteFrom(e, c.remote);
      ch.state = true;
      return;
    case "sleep":
      c.asleep = e.asleep ? num(e.at) : null;
      ch.state = true;
      return;
    case "effort":
      // The level claude applies, as the relay read it.
      c.effort = str(e.level);
      ch.state = true;
      return;
    case "commands":
      c.commands = Array.isArray(e.commands) ? (e.commands as Command[]) : [];
      ch.state = true;
      return;
    case "api_retry":
      // Claude retries a call mid-turn: a quiet status, not a feed entry.
      // The status line says what it waits on.
      c.status = `retrying · attempt ${Number(e.attempt) || 1} of ${Number(e.max_retries) || "?"}`;
      c.retryWhy = retryWhy(e);
      c.running = true;
      ch.state = true;
      return;
    case "api_error":
      // Claude gave up on a call: the error in plain words, where the reply
      // would be. A subagent's sits under its call and ends no turn.
      add({ k: "end", key: serial("end"), status: "api_error", reason: str(e.error), result: str(e.text), ...(num(e.status) ? { code: num(e.status) } : {}) }, e.parent);
      if (!e.parent) c.apiError = str(e.text);
      return;
    case "status":
      c.status = str(e.status);
      c.retryWhy = "";
      if (c.status) c.running = true;
      ch.state = true;
      return;
    case "band":
      // The band above the composer a mod draws (chat_band.ts), or none.
      c.band = bandTree(e.tree);
      ch.state = true;
      return;
    case "status_line": {
      const p = str(e.plugin);
      if (typeof e.text === "string" && e.text) c.lines[p] = e.text;
      else delete c.lines[p];
      ch.state = true;
      return;
    }
    case "message_start":
      // The main thread's reply began: the retry before it worked. A
      // subagent's message says nothing of the main thread's call.
      if (!e.parent) {
        if (c.status.startsWith("retrying")) c.status = "";
        c.retryWhy = "";
      }
      c.running = true;
      ch.state = true;
      return;
    case "text_delta":
    case "thinking_delta":
    case "text":
    case "thinking": {
      const k = e.kind.startsWith("thinking") ? "thinking" : "text";
      const key = `${k}:${str(e.message_id)}:${num(e.index)}`;
      const done = !e.kind.endsWith("_delta");
      const it = findKey(c, k, key);
      if (it) {
        it.text = done ? str(e.text) : it.text + str(e.text);
        it.done = done;
        touched(key);
      } else add({ k, key, text: str(e.text), done }, e.parent);
      return;
    }
    case "tool_call":
      add({
        k: "tool", key: `tool:${str(e.id)}`, id: str(e.id), name: str(e.name), input: obj(e.input), result: null, hook: null, task: null, children: [], ended: false,
        ...(num(e.at) ? { at: num(e.at) } : {}), ...(str(e.message_id) ? { message: str(e.message_id) } : {}),
      }, e.parent);
      c.open.add(`tool:${str(e.id)}`);
      return;
    case "tool_result": {
      c.lastResult.set(str(e.parent), str(e.tool_use_id));
      const t = findTool(c, str(e.tool_use_id));
      if (!t) return;
      t.result = { text: str(e.content), error: !!e.is_error };
      if (num(e.at)) t.doneAt = num(e.at);
      c.open.delete(t.key);
      touched(t.key);
      return;
    }
    case "tool_progress": {
      // Claude's word on how long a call has run; a heartbeat is about a
      // background Agent call. Nothing is drawn of its own: a line for a
      // call this feed does not hold (yet) is let go.
      const t = findTool(c, str(e.tool_use_id));
      if (!t || (t.result && !t.task)) return;
      t.progress = { s: num(e.elapsed_s), ...(num(e.at) ? { at: num(e.at) } : {}) };
      touched(t.key);
      return;
    }
    case "hook_outcome": {
      const t = findTool(c, str(e.tool_use_id));
      if (!t) return;
      t.hook = { decision: str(e.decision), reason: str(e.reason), raw: rawOf(e) };
      touched(t.key);
      // A subagent's call is not a top-level entry: no row follows it there.
      const at = c.items.indexOf(t);
      const next = at >= 0 ? c.items[at + 1] : undefined;
      if (next?.k === "hooks") touched(next.key);
      return;
    }
    case "permission_denied": {
      // Claude Code refused a call without asking: the call's card says so,
      // as for a hook. A hook's own words for the same call win.
      const t = findTool(c, str(e.tool_use_id));
      if (!t) {
        // No call here to say it on: a notice, so it is not lost.
        const h = { by: str(e.by), reason: str(e.reason) };
        add({ k: "info", key: serial("info"), content: `${refusedTitle(h, str(e.tool) || "tool")}: ${str(e.reason)}`, level: "warning" });
        return;
      }
      if (t.hook) return;
      t.hook = { decision: "deny", reason: str(e.reason), raw: rawOf(e), by: str(e.by) || "other" };
      touched(t.key);
      return;
    }
    case "hook": {
      // Lifecycle hooks in a row share one line of chips; a finished hook
      // updates the chip its start made.
      const id = str(e.hook_id);
      const chip = { id, name: str(e.name), event: str(e.event), outcome: str(e.outcome) };
      const at = c.hookRows.get(id);
      const had = at ? findKey(c, "hooks", at)?.chips.find((x) => x.id === id) : undefined;
      const lastItem = c.items[c.items.length - 1];
      const row = lastItem?.k === "hooks" ? lastItem : null;
      if (had && at) {
        if (chip.outcome) had.outcome = chip.outcome;
        touched(at);
      } else if (row) {
        row.chips.push(chip);
        c.hookRows.set(id, row.key);
        touched(row.key);
      } else {
        const key = serial("hooks");
        c.hookRows.set(id, key);
        add({ k: "hooks", key, chips: [chip] });
      }
      return;
    }
    case "task": {
      const tid = str(e.task_id);
      const use = str(e.tool_use_id) || c.tasks[tid] || "";
      if (tid && use) c.tasks[tid] = use;
      const t = findTool(c, use);
      if (!t) return;
      t.task = taskFrom(e, t.task);
      touched(t.key);
      return;
    }
    case "background":
      c.background = num(e.count);
      c.shells = (Array.isArray(e.tasks) ? e.tasks : []).filter((t) => !["", "local_agent", "local_workflow"].includes(str(obj(t).task_type))).length;
      ch.state = true;
      return;
    case "permission":
    case "question": {
      const id = str(e.request_id);
      c.pending.set(id, e);
      add({ k: "card", key: `card:${id}`, request_id: id, ev: e, state: "waiting", by: "" });
      ch.state = true;
      return;
    }
    case "answered":
    case "cancelled": {
      const id = str(e.request_id);
      const was = oldestWaiting(c);
      c.pending.delete(id);
      const it = findKey(c, "card", `card:${id}`);
      if (it) {
        it.state = e.kind === "answered" ? "answered" : "withdrawn";
        it.by = str(e.by);
        if (e.answer && typeof e.answer === "object") it.answer = obj(e.answer);
        touched(it.key);
      }
      const next = oldestWaiting(c);
      if (next && next !== was && c.index.has(`card:${next}`)) touched(`card:${next}`);
      ch.state = true;
      return;
    }
    case "sent":
      c.lastResult.delete("");
      add({ k: "user", key: serial(`user:${str(e.id)}`), id: str(e.id), text: str(e.text), sender: senderName(e.sender),
        ...(Array.isArray(e.images) && e.images.length ? { images: e.images as ImageMeta[] } : {}), ...(e.steer === true ? { steer: true } : {}) });
      c.running = true;
      c.apiError = null;
      ch.state = true;
      return;
    case "queued": {
      const q: Queued = { id: str(e.id), text: str(e.text), held: !!e.held, sender: e.sender, ...(Array.isArray(e.images) && e.images.length ? { images: e.images as ImageMeta[] } : {}) };
      const at = c.queue.findIndex((x) => x.id === q.id);
      if (at >= 0) c.queue[at] = q;
      else c.queue.push(q);
      ch.state = true;
      return;
    }
    case "unqueued":
      c.queue = c.queue.filter((q) => q.id !== str(e.id));
      ch.state = true;
      return;
    case "note": {
      const sizes = imageNote(str(e.text));
      if (!sizes) {
        add({ k: "note", key: serial("note"), text: str(e.text) }, e.parent);
        return;
      }
      for (const image of sizes) {
        // An image result has no text of its own. One this line cannot be
        // about leaves the size a note.
        const t = findTool(c, c.lastResult.get(str(e.parent)) ?? "");
        if (t?.result && !t.result.error && !t.result.text && !t.image) {
          t.image = image;
          touched(t.key);
        } else add({ k: "note", key: serial("note"), text: imageSizeText(image) }, e.parent);
      }
      return;
    }
    case "informational": {
      const content = str(e.content).trim();
      if (content) add({ k: "info", key: serial("info"), content, level: str(e.level) });
      return;
    }
    case "shell":
      shellEvent(c, e, ch);
      return;
    case "aside":
      asideEvent(c, e, ch);
      return;
    case "compact":
      add({ k: "compact", key: serial("compact"), trigger: str(e.trigger), pre: num(e.pre_tokens), post: num(e.post_tokens) });
      // The ring shows the context compaction left, until the next turn's usage.
      if (c.usage && num(e.post_tokens)) {
        c.usage.context = num(e.post_tokens);
        ch.state = true;
      }
      return;
    case "usage":
      c.usage = {
        input: num(e.input_tokens) + num(e.cache_read_tokens) + num(e.cache_creation_tokens),
        output: num(e.output_tokens),
        cost: num(e.cost_usd),
        context: num(e.context_tokens),
        window: num(e.context_window),
      };
      ch.state = true;
      return;
    case "turn_end": {
      c.running = false;
      c.status = "";
      c.retryWhy = "";
      c.lastEnd = typeof e.seq === "number" && e.seq < c.liveFrom ? null
        : { ok: str(e.status) === "completed" && !CUT_SHORT.has(str(e.reason)), ms: num(e.duration_ms) };
      endCalls(c, ch);
      // A queued message stays queued; after a stop the relay marks it held.
      if (str(e.status) === "interrupted") for (const q of c.queue) q.held = true;
      // A turn that did not complete says why; a completed one needs no
      // line, nor does one whose API error the feed already shows.
      // A failure for another reason (max turns, say) still gets its line.
      const said = c.apiError !== null && (str(e.status) === "failed" || str(e.status) === "limited") && (!str(e.result) || str(e.result) === c.apiError);
      c.apiError = null;
      if (str(e.status) !== "completed" && !said) add({ k: "end", key: serial("end"), status: str(e.status), reason: str(e.reason), result: str(e.result), ...(num(e.api_error_status) ? { code: num(e.api_error_status) } : {}) });
      c.turnClosed = true;
      ch.state = true;
      return;
    }
    case "raw":
      add({ k: "raw", key: serial("raw"), line: str(e.line) });
      return;
    case "history": {
      // A resumed session's earlier turns, from its transcript. A page with
      // a feed already has them (its relay restarted): it skips to the end
      // bound. An empty one draws them, then the seam where the session
      // went on.
      if (str(e.phase) === "start") {
        if (c.items.length) c.skipping = true;
        else {
          const older = num(e.earlier);
          const left = e.partial === true ? " · older turns not shown" : older ? ` · ${older} older turn${older === 1 ? "" : "s"} not shown` : "";
          add({ k: "resumed", key: serial("resumed"), text: `Earlier in this session${left}` });
        }
      } else if (c.skipping) c.skipping = false;
      else add({ k: "resumed", key: serial("resumed") });
      return;
    }
    case "checkpoint": {
      const turn = str(e.turn);
      const key = `ext:checkpoint:${turn}`;
      const had = findKey(c, "ext", key);
      if (had) {
        had.evs.push(e);
        touched(key);
      } else if (str(e.phase) === "before") c.extHeld.set(turn, e);
      else {
        const before = c.extHeld.get(turn);
        c.extHeld.delete(turn);
        add({ k: "ext", key, kind: "checkpoint", evs: before ? [before, e] : [e] });
      }
      return;
    }
    default:
      // control_ack, rate_limit and command (where claude is with a steer)
      // draw nothing; a kind this page does not know yet is kept as raw, so
      // nothing Claude said is dropped.
      // suggestion (claude's predicted next prompt) is chat_turns.ts's to show.
      if (e.kind === "control_ack" || e.kind === "rate_limit" || e.kind === "suggestion") return;
      if (e.kind === "command") {
        // A steer that came too late for its turn starts the next one.
        if (e.state === "started" && !c.running) {
          c.running = true;
          ch.state = true;
        }
        return;
      }
      add({ k: "raw", key: serial("raw"), line: JSON.stringify(e) });
  }
}

/** A task's state after one task event: what the event says over what was
 *  known. A workflow's full list replaces the last; between lists, only its
 *  agents' tool-call counts move. */
function taskFrom(e: Ev, was: Task | null): Task {
  const t: Task = { ...(was ?? { status: "", description: "", summary: "" }) };
  t.status = str(e.status) || str(e.phase);
  t.description = str(e.description) || t.description;
  t.summary = str(e.summary) || t.summary;
  if (str(e.task_type)) t.type = str(e.task_type);
  if (str(e.workflow_name)) t.workflowName = str(e.workflow_name);
  if (str(e.last_tool)) t.lastTool = str(e.last_tool);
  if (num(e.end)) t.end = num(e.end);
  // The event that ended it says when, if nothing else did (a background
  // agent's call returned at its launch, so its result's time will not do).
  else if (!t.end && num(e.at) && ["completed", "failed", "killed", "stopped"].includes(t.status)) t.end = num(e.at);
  if (str(e.phase) === "started" && num(e.at) && !t.startedAt) t.startedAt = num(e.at);
  const u = obj(e.usage);
  if (e.usage) t.usage = { tokens: num(u.tokens), toolUses: num(u.tool_uses), durationMs: num(u.duration_ms) };
  const w = obj(e.workflow);
  if (e.workflow) {
    const list = (v: unknown) => (Array.isArray(v) ? v.map(obj) : []);
    t.workflow = {
      phases: list(w.phases).map((p) => ({ index: num(p.index), title: str(p.title) })),
      agents: list(w.agents).map((a) => ({
        index: num(a.index), id: str(a.id), label: str(a.label), phase: num(a.phase), phaseTitle: str(a.phase_title), state: str(a.state),
        model: str(a.model), ...(num(a.started_at) ? { startedAt: num(a.started_at) } : {}), ...(num(a.last_at) ? { lastAt: num(a.last_at) } : {}),
        ...(typeof a.duration_ms === "number" ? { durationMs: num(a.duration_ms) } : {}),
        tokens: num(a.tokens), toolCalls: num(a.tool_calls), lastTool: str(a.last_tool), lastSummary: str(a.last_summary), result: str(a.result), error: str(a.error),
      })),
    };
  } else if (Array.isArray(e.agent_calls) && t.workflow) {
    // [index, count] pairs: a count only grows.
    const agents = t.workflow.agents.map((a) => ({ ...a }));
    for (const pair of e.agent_calls) {
      if (!Array.isArray(pair)) continue;
      const a = agents.find((x) => x.index === num(pair[0]));
      if (a) a.toolCalls = Math.max(a.toolCalls, num(pair[1]));
    }
    t.workflow = { ...t.workflow, agents };
  }
  return t;
}

/** A tool call's one-line summary, for its card's header: the file, the
 *  command, the pattern, what the subagent was asked. */
export function toolSummary(name: string, input: Record<string, unknown>): string {
  const s = (k: string) => str(input[k]);
  switch (name) {
    case "Bash":
      return s("command").split("\n")[0];
    case "Read":
    case "Edit":
    case "MultiEdit":
    case "Write":
    case "NotebookEdit":
      return s("file_path") || s("notebook_path");
    case "Grep":
      return s("pattern") + (s("path") ? `  in ${s("path")}` : "");
    case "Glob":
      return s("pattern");
    case "WebFetch":
      return s("url");
    case "WebSearch":
      return s("query");
    case "Task":
    case "Agent":
      return s("description") || s("subagent_type");
    case "Skill":
      return s("skill") || s("command");
    case "TodoWrite":
      return `${Array.isArray(input.todos) ? input.todos.length : 0} todos`;
    default: {
      const first = Object.values(input).find((v) => typeof v === "string") as string | undefined;
      return (first ?? "").split("\n")[0];
    }
  }
}

/** A line of a diff: kept, removed or added. */
export type DiffLine = { t: "ctx" | "del" | "add"; s: string };

/** What an edit changes, as diff lines: Edit's old and new strings,
 *  MultiEdit's edits one after another, Write's whole file as added. Long
 *  ones are cut at `max` lines, with the count of the rest. */
type Diff = { lines: DiffLine[]; more: number; add: number; del: number };
/** Each call's diff, kept: a card redraws often, its input never changes. */
const diffs = new WeakMap<object, Map<string, Diff | null>>();

export function toolDiff(name: string, input: Record<string, unknown>, max = 60): Diff | null {
  let byKey = diffs.get(input);
  if (!byKey) diffs.set(input, (byKey = new Map()));
  const k = `${name}:${max}`;
  if (!byKey.has(k)) byKey.set(k, diffOf(name, input, max));
  return byKey.get(k)!;
}

function diffOf(name: string, input: Record<string, unknown>, max: number): Diff | null {
  const split = (v: unknown) => (typeof v === "string" && v !== "" ? v.replace(/\r\n?/g, "\n").split("\n") : []);
  let lines: DiffLine[] = [];
  const pair = (o: unknown, n: unknown) => {
    const a = split(o), b = split(n);
    // Lines shared at the start and the end are context, the rest changed.
    let head = 0;
    while (head < a.length && head < b.length && a[head] === b[head]) head++;
    let tail = 0;
    while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
    for (const s of a.slice(0, head)) lines.push({ t: "ctx", s });
    for (const s of a.slice(head, a.length - tail)) lines.push({ t: "del", s });
    for (const s of b.slice(head, b.length - tail)) lines.push({ t: "add", s });
    for (const s of a.slice(a.length - tail)) lines.push({ t: "ctx", s });
  };
  if (name === "Edit") pair(input.old_string, input.new_string);
  else if (name === "MultiEdit" && Array.isArray(input.edits)) for (const ed of input.edits) pair(obj(ed).old_string, obj(ed).new_string);
  else if (name === "Write") lines = split(input.content).map((s) => ({ t: "add", s }));
  else return null;
  const add = lines.filter((l) => l.t === "add").length;
  const del = lines.filter((l) => l.t === "del").length;
  const more = Math.max(0, lines.length - max);
  return { lines: lines.slice(0, max), more, add, del };
}

/** A tool's result, cut for its card: the first `max` lines, and how many
 *  more there were. */
export function clipOutput(text: string, max = 24): { text: string; more: number } {
  const lines = text.replace(/\r\n?/g, "\n").replace(/\n+$/, "").split("\n");
  return { text: lines.slice(0, max).join("\n"), more: Math.max(0, lines.length - max) };
}

/** Whether auto mode's check gave no verdict on a call: it was down, cut off,
 *  the chat was too long for it, or its verdict was on an older form of the
 *  call. Claude Code blocks the call all the same,
 *  so the card must not read as a decision. The words are Claude Code's own. */
export function noVerdict(h: { reason?: string; by?: string }): boolean {
  return (h.by === "classifier" || !!h.by?.startsWith("auto_mode"))
    && /^classifier (unavailable|verdict out of date|transcript exceeded|request (aborted|blocked by a safety monitor))/i.test((h.reason ?? "").trim());
}

/** What refused a call, for the middle of a sentence. */
export function refuser(h: { by?: string }): string {
  switch (h.by) {
    case undefined: case "hook": return "a hook";
    case "safetyCheck": return "Claude Code's safety check";
    case "classifier": return "auto mode";
    case "rule": return "a permission rule";
    case "mode": return "the permission mode";
    default: return h.by.startsWith("auto_mode") ? "auto mode" : "Claude Code";
  }
}

/** A refusal card's title. */
export function refusedTitle(h: { reason?: string; by?: string }, tool: string): string {
  if (noVerdict(h)) return `Auto mode's check gave no answer, so this ${tool} call did not run`;
  const who = refuser(h);
  return `${who.charAt(0).toUpperCase()}${who.slice(1)} refused this ${tool} call`;
}

/** A refusal's words for its card: a hook's split from the event it ran on
 *  (hookParts), Claude Code's own as they are. */
export function refusalParts(h: { decision: string; reason: string; by?: string }): { on: string; message: string } {
  if (noVerdict(h)) return { on: "", message: `Auto mode's check gave no answer, so this call did not run. That does not mean the call was unsafe.\nClaude Code said: ${h.reason.trim()}` };
  if (h.by) return { on: "", message: h.reason.trim() || "Claude Code gave no reason." };
  const p = hookParts(h.reason);
  return { on: p.on, message: p.message || `The hook said ${h.decision}.` };
}

/** A tool card's state word: running, done, failed, refused (and by what),
 *  or a subagent's status. */
export function toolState(t: Tool): { word: string; cls: "run" | "ok" | "bad" } {
  if (t.hook && t.hook.decision !== "allow" && t.hook.decision !== "approve") return { word: noVerdict(t.hook) ? "blocked, no answer from auto mode's check" : `refused by ${refuser(t.hook)}`, cls: "bad" };
  // A subagent or background task: its own status, whatever its call
  // returned (a background one returns at once and runs on).
  if (t.task) {
    const st = t.task.status;
    if (st === "failed" || st === "killed" || st === "stopped") return { word: st, cls: "bad" };
    if (st !== "completed") return { word: st === "started" || st === "progress" || !st ? running(t) : st, cls: "run" };
    const n = t.children.filter((x) => x.k === "tool").length;
    return { word: n ? `done · ${n} tool${n === 1 ? "" : "s"}` : "done", cls: "ok" };
  }
  if (!t.result) return t.ended ? { word: "stopped", cls: "bad" } : { word: running(t), cls: "run" };
  if (t.result.error) return { word: "failed", cls: "bad" };
  const d = toolDiff(t.name, t.input);
  if (d) return { word: `+${d.add} −${d.del}`, cls: "ok" };
  return { word: "done", cls: "ok" };
}

/** "running", with how long by Claude's latest count once it has said. */
function running(t: Tool): string {
  if (!t.progress || t.progress.s < 1) return "running";
  const s = Math.round(t.progress.s);
  const m = Math.floor(s / 60);
  return `running · ${s < 60 ? `${s}s` : m < 60 ? `${m}m${String(s % 60).padStart(2, "0")}s` : `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m`}`;
}

/** A note as the person reads it: a local command's output without the
 *  tags Claude Code wraps it in. */
export function noteText(text: string): string {
  return text.replace(/<\/?(local-command-stdout|local-command-stderr|command-name|command-message|command-args)>/g, "").trim();
}

/** The image sizes in a note Claude Code wrote for Claude about images
 *  ("[Image: original 1360x6711, displayed at 522x2576. Multiply ...]"), or
 *  null for any other note. A "[Image: source: PATH]" line gives none: the
 *  person's message already shows that image. */
export function imageNote(text: string): ImageSize[] | null {
  const out: ImageSize[] = [];
  for (const l of text.trim().split("\n")) {
    if (/^\[Image: source: .+\]$/.test(l)) continue;
    const m = /^\[Image: original (\d+)x(\d+), displayed at (\d+)x(\d+)\.[^\]]*\]$/.exec(l);
    if (!m) return null;
    out.push({ w: +m[1], h: +m[2], shownW: +m[3], shownH: +m[4] });
  }
  return out;
}

/** An image's size in words, with how much of it Claude was shown. */
export function imageSizeText(i: ImageSize): string {
  return `${i.w} × ${i.h} image, shown to Claude at ${i.shownW} × ${i.shownH} (${Math.max(1, Math.round((i.shownW / i.w) * 100))}% size)`;
}

/** A token count in a few characters: 950, 27k, 1.2M. */
export function tokens(n: number): string {
  if (n < 1000) return String(n);
  if (n < 1_000_000) return `${Math.round(n / 1000)}k`;
  return `${(n / 1_000_000).toFixed(1)}M`;
}

// What a retry waits on, from its api_retry event: a stall (the API sent
// nothing), or the error's kind or status. "" when it says neither.
export function retryWhy(e: Ev): string {
  if (num(e.waited_ms) > 0) return "Waiting for API response";
  const status = num(e.error_status);
  const kind = str(e.error);
  if (status === 529 || kind.startsWith("overloaded")) return "API overloaded";
  if (status === 429 || kind.startsWith("rate_limit")) return "Rate limited";
  if (status === 401 || status === 403 || kind === "authentication_failed") return "Sign-in refused";
  if (status) return `API error ${status}`;
  // No status at all: the call never reached the API or never came back.
  return kind ? "Connection trouble" : "";
}

// The status line's words for a retry: "API overloaded · retrying,
// attempt 2 of 10", or the bare "Retrying · attempt 2 of 10".
export function retryWord(status: string, why: string): string {
  return why ? `${why} · retrying,${status.slice(status.indexOf("·") + 1)}` : `R${status.slice(1)}`;
}

const API_HEADS: Record<string, string> = {
  overloaded: "Claude's API is overloaded",
  rate_limit: "The API rate limit was hit",
  authentication_failed: "The API refused the sign-in",
  billing_error: "The API reported a billing problem",
  invalid_request: "The API refused the request",
  server_error: "The API had a server error",
  model_not_found: "The API does not know this model",
  max_output_tokens: "The reply hit the output limit",
};

// An API error in plain words. Claude Code prints a raw one as
// `API Error: 529 {"type":"error","error":{...}}`: that becomes what went
// wrong, the status, and the API's own message when it adds anything.
// Text Claude Code worded itself ("Invalid API key · Please run /login")
// stands as it is.
export function apiErrorText(kind: string, code: number, text: string): string {
  const t = text.trim();
  const m = /^API Error:?\s*(\d{3})?\s*([\s\S]*)$/.exec(t);
  if (t && !m) return t;
  const status = code || Number(m?.[1]) || 0;
  const byStatus = status === 529 ? "overloaded" : status === 429 ? "rate_limit" : status === 401 || status === 403 ? "authentication_failed" : status >= 500 ? "server_error" : status === 400 ? "invalid_request" : "";
  const head = API_HEADS[kind] ?? API_HEADS[byStatus] ?? "The API returned an error";
  let detail = (m?.[2] ?? "").trim();
  if (detail.startsWith("{")) {
    try {
      const j = JSON.parse(detail) as { error?: { message?: unknown }; message?: unknown };
      detail = str(j.error?.message) || str(j.message) || detail;
    } catch {
      // Not JSON after all: its text is the detail.
    }
  }
  detail = detail.replace(/\s+/g, " ");
  if (detail.length > 300) detail = `${detail.slice(0, 300)}…`;
  const adds = detail && !head.toLowerCase().includes(detail.toLowerCase().replace(/[.!]+$/, ""));
  return `${head}${status ? ` (${status})` : ""}${adds ? `: ${detail}` : "."}`;
}

/** How warm a gauge (context, five-hour usage) wears its fill, in percent. */
export const GAUGE_WARN = 80;

/** The context ring: how full the last call left the context, or null when
 *  the relay gave no per-call usage or window (an older relay, a local
 *  command). The words are the ring's tooltip. */
export function contextGauge(u: Chat["usage"]): { frac: number; label: string; title: string; warn: boolean } | null {
  if (!u || !u.context || !u.window) return null;
  const frac = Math.min(1, u.context / u.window);
  const pct = Math.round(frac * 100);
  return {
    frac,
    label: tokens(u.context),
    title: `Context: ${tokens(u.context)} of ${tokens(u.window)} tokens (${pct}%). The last turn: ${u.input.toLocaleString()} tokens in, ${u.output.toLocaleString()} out`,
    warn: pct >= GAUGE_WARN,
  };
}

/** The context a chat must hold before it offers to compact: under this a
 *  cold re-read is cheap, and compacting mostly loses detail. */
export const COMPACT_FROM = 200_000;
/** How long before the cache goes cold the offer shows. Both numbers, and the
 *  words below, match crew's notice and status line (crew-core cachefacts.rs). */
export const COMPACT_LEAD_MS = 10 * 60_000;
/** When a session's last request ran, and when its cache goes cold (ms). */
export type CacheClock = { asked: number; stale: number };

/** The Compact button's words beside the context ring, or null when there is
 *  nothing to offer. */
export function compactOffer(c: Pick<Chat, "usage" | "running" | "gone">, clock: CacheClock | null, now: number): { words: string; title: string } | null {
  if (c.running || c.gone || !clock || !c.usage || c.usage.context < COMPACT_FROM) return null;
  const life = clock.stale - clock.asked;
  // A five-minute cache offers in its last half, not all of its life.
  const lead = Math.min(COMPACT_LEAD_MS, life / 2);
  const left = clock.stale - now;
  if (left > lead) return null;
  const size = tokens(c.usage.context);
  if (left <= 0) return { words: "cache cold", title: `Claude's cache of this chat has expired, so your next message re-reads all ${size} tokens. Compact first to make the turns after it smaller.` };
  return { words: `cache cold in ${Math.ceil(left / 60_000)}m`, title: `After that your next message re-reads all ${size} tokens. Compacting now, while they are cached, costs far less.` };
}

/** What a stopped or failed turn's line says. */
export function endText(status: string, reason: string, result: string, code = 0): string {
  if (status === "interrupted") return "Stopped.";
  if (status === "api_error") return apiErrorText(reason, code, result);
  const api = /^API Error\b/.test(result.trim());
  if (status === "limited") return api ? apiErrorText("rate_limit", code, result) : `Usage limit reached${result ? `: ${result}` : "."}`;
  if (api) return apiErrorText("", code, result);
  return `The turn failed${reason && reason !== "error" ? ` (${reason.replace(/_/g, " ")})` : ""}${result ? `: ${result}` : "."}`;
}

/** Visual tone for an informational card from its level word. */
export function infoTone(level: string): "info" | "warn" | "bad" {
  const l = level.trim().toLowerCase();
  if (l === "error" || l === "critical") return "bad";
  if (l === "warning" || l === "warn") return "warn";
  return "info";
}

/** Display label for an informational card's level, or "Notice" when none was given. */
export function infoLabel(level: string): string {
  const l = level.trim();
  if (!l) return "Notice";
  return l.charAt(0).toUpperCase() + l.slice(1).toLowerCase();
}

/** What Enter does in the composer: send the text, keep it as a new line
 *  (Shift), or nothing (an empty box, or an IME still composing). The
 *  Dock's own keys (⌘ and digits, Escape) are never the composer's. */
export function composerKey(e: { key: string; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean; altKey: boolean; isComposing: boolean }, text: string): "send" | "newline" | "blur" | null {
  if (e.isComposing) return null;
  if (e.key === "Escape") return "blur";
  if (e.key !== "Enter") return null;
  if (e.shiftKey || e.altKey) return "newline";
  if (e.metaKey || e.ctrlKey) return null;
  return text.trim() ? "send" : null;
}

/** The person's own prompts in this chat, oldest first, for the composer's
 *  ↑: other senders' messages and picture-only ones are left out, and one
 *  sent twice in a row counts once. */
export function ownPrompts(items: Item[]): string[] {
  const out: string[] = [];
  for (const it of items) {
    if (it.k !== "user" || senderName(it.sender) !== "you" || !it.text.trim()) continue;
    if (out[out.length - 1] !== it.text) out.push(it.text);
  }
  return out;
}

/** Where ↑ and ↓ are in the prompts sent before. `text` is the one shown. */
export type Recall = { at: number; text: string };

/** What ↑ or ↓ puts in the composer: an earlier prompt, a later one, or
 *  (past the newest) an empty box again. ↑ starts only from an empty box, and
 *  goes on only while the box holds the recalled prompt untouched with the
 *  caret at its end, so in any other text the arrows move the caret. Null
 *  when the key is not recall's. */
export function recallStep(
  e: { key: string; shiftKey: boolean; metaKey: boolean; ctrlKey: boolean; altKey: boolean; isComposing: boolean },
  box: { value: string; start: number; end: number }, prompts: string[], now: Recall | null,
): { value: string; now: Recall | null } | null {
  if (e.isComposing || e.shiftKey || e.metaKey || e.ctrlKey || e.altKey) return null;
  if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return null;
  const on = now !== null && box.value === now.text && box.start === box.value.length && box.end === box.value.length;
  if (!on && (box.value !== "" || e.key === "ArrowDown")) return null;
  const at = (on ? now.at : prompts.length) + (e.key === "ArrowUp" ? -1 : 1);
  if (at < 0) return { value: box.value, now };
  if (at >= prompts.length) return { value: "", now: null };
  return { value: prompts[at], now: { at, text: prompts[at] } };
}

/** The box when a queued message comes back to be edited: before whatever
 *  is typed there, so neither is lost. */
export function editBack(queued: string, draft: string): string {
  return draft.trim() ? `${queued}\n\n${draft}` : queued;
}

/** Whether a queued message can come back to the composer: the person's
 *  own, with no picture (the page has only a picture's name, not its data). */
export function canEditQueued(q: Queued): boolean {
  return senderName(q.sender) === "you" && !q.images?.length && !!q.text.trim();
}

/** The held queue's line: what waits, and that it waits for the person. */
export function heldLine(queue: Queued[]): string {
  const n = queue.filter((q) => q.held).length;
  if (!n) return "";
  return n === 1 ? "Stopped: this message waits until you send it or take it out." : `Stopped: these ${n} messages wait until you send them or take them out.`;
}

/** The queue's toggle: how many wait, and how many of them are held
 *  ("3 queued · 1 held"); "" when none wait. */
export function queueCount(queue: Queued[]): string {
  if (!queue.length) return "";
  const held = queue.filter((q) => q.held).length;
  return held ? `${queue.length} queued · ${held} held` : `${queue.length} queued`;
}

// ---- cards: what each offers and the answer it sends ----

/** One choice on a permission card: its words, what it saves and where,
 *  and the answer it sends. `deny` asks for a reason first; `mode` is the
 *  permission mode it puts the chat in (the accept-edits suggestion). */
export type Choice = { label: string; detail: string; response: Record<string, unknown> | null; deny?: boolean; mode?: string };

/** Where a suggestion's rule is kept, as the person reads it. */
export function savedWhere(dest: unknown): string {
  switch (dest) {
    case "localSettings":
      return "saved in .claude/settings.local.json";
    case "projectSettings":
      return "saved in .claude/settings.json";
    case "userSettings":
      return "saved in ~/.claude/settings.json";
    case "session":
      return "for this session";
    default:
      return typeof dest === "string" && dest ? `kept in ${dest}` : "";
  }
}

/** A rule as Claude Code writes it: Bash(touch x), or the bare tool. */
export function ruleText(r: unknown): string {
  const o = obj(r);
  const tool = str(o.toolName);
  const content = str(o.ruleContent);
  return content ? `${tool}(${content})` : tool;
}

const MODES: Record<string, string> = {
  default: "Ask before edits",
  acceptEdits: "Accept edits",
  plan: "Plan only",
  auto: "Auto: a classifier decides",
  manual: "Ask for everything",
  dontAsk: "Deny what isn't allowed",
  bypassPermissions: "Ask for nothing",
};

/** A permission mode as the pill names it. */
export function modeName(mode: string): string {
  return MODES[mode] ?? mode;
}

/** The modes the pill offers. Asking for nothing stays out of the pill: it
 *  is chosen where a session starts, on purpose. */
export const PILL_MODES = ["default", "acceptEdits", "plan"];

/** The pill's modes: auto first, always (a chat starts there; where auto
 *  isn't set up, the chat says why when it is picked). `_first` is the mode
 *  Claude started in. */
export function pillModes(_first: string): string[] {
  return ["auto", ...PILL_MODES];
}

/** The models the pill offers, by Claude Code's aliases. */
export const PILL_MODELS = ["opus", "sonnet", "haiku"];

/** The model ids a chat's model pill offers: the relay's advertised list
 *  when present (ACP / agy), else Claude's aliases. */
export function pillModels(c: Chat): string[] {
  return c.models.length ? c.models.map((m) => m.id) : PILL_MODELS;
}

/** A model's display label for chat `c`: its advertised name when present,
 *  else `modelName(id)`. */
export function modelLabel(c: Chat, id: string): string {
  const hit = c.models.find((m) => m.id === id);
  return hit ? hit.name : modelName(id);
}

/** A model as the pill names it: "Haiku 5.5" for claude-haiku-5-5, "Opus"
 *  for the alias. An id in another shape stays as it is. */
export function modelName(id: string): string {
  const m = /^(?:claude-)?([a-z]+)(?:-(\d+)-(\d+))?(?:-\d{8})?(\[1m\])?$/.exec(id);
  if (!m) return id;
  const name = m[1][0].toUpperCase() + m[1].slice(1);
  return `${name}${m[2] ? ` ${m[2]}.${m[3]}` : ""}${m[4] ? " (1M)" : ""}`;
}

/** A permission card's choices, in the order its number keys pick them:
 *  Allow, one Always allow per suggestion, then Deny. */
export function permissionChoices(ev: Ev): Choice[] {
  const input = obj(ev.input);
  const allow = (extra: Record<string, unknown> = {}) => ({ behavior: "allow", updatedInput: input, ...extra });
  const out: Choice[] = [{ label: "Allow", detail: "this once", response: allow() }];
  for (const s of Array.isArray(ev.suggestions) ? ev.suggestions : []) {
    const o = obj(s);
    const where = savedWhere(o.destination);
    const keep = allow({ updatedPermissions: [s] });
    if (o.type === "addRules" && Array.isArray(o.rules)) {
      const rules = o.rules.map(ruleText).filter(Boolean);
      out.push({ label: `Always allow ${rules.join(", ")}`, detail: where, response: keep });
    } else if (o.type === "addDirectories" && Array.isArray(o.directories)) {
      out.push({ label: `Always allow in ${o.directories.join(", ")}`, detail: where, response: keep });
    } else if (o.type === "setMode") {
      out.push({ label: `Allow, then ${modeName(str(o.mode)).toLowerCase()}`, detail: `sets the mode ${where}`, response: keep, mode: str(o.mode) });
    }
  }
  out.push({ label: "Deny", detail: "with a reason Claude reads", response: null, deny: true });
  return out;
}

/** The choices that allow more than this once, when there are enough of them to
 *  fold into one row on a small screen: one alone is a row already. */
export function lastingChoices(all: Choice[]): Choice[] {
  const keep = all.slice(1).filter((c) => !c.deny);
  return keep.length > 1 ? keep : [];
}

/** What an answer said, in a few words, from the relay's record of it:
 *  "Allowed", a kept rule's choice, "Denied, “why”", a question's picks.
 *  "" when the record says nothing (a relay older than the field). */
export function answerWords(ev: Ev, a: Record<string, unknown> | undefined): string {
  if (!a) return "";
  if (a.behavior === "deny") {
    const why = str(a.message);
    return why && why !== "The person denied this." ? `Denied, “${why}”` : "Denied";
  }
  const answers = obj(a.answers);
  if (Object.keys(answers).length) return Object.values(answers).map(str).join("; ");
  const kept = Array.isArray(a.updatedPermissions) ? a.updatedPermissions : [];
  if (kept.length) {
    const want = JSON.stringify(kept[0]);
    const ch = permissionChoices(ev).find((c) => JSON.stringify((c.response?.updatedPermissions as unknown[] | undefined)?.[0]) === want);
    return ch?.label ?? "Allowed, and the rule kept";
  }
  return a.behavior === "allow" ? "Allowed" : "";
}

/** A question's picks in an answer's record, by question. A multi-select's
 *  picks are joined with ", " and a label can hold a comma itself, so the
 *  answer is read as a run of the question's own labels, longest first. */
export function answerPicks(ev: Ev, a: Record<string, unknown> | undefined): Record<string, string[]> {
  const answers = obj(a?.answers);
  const out: Record<string, string[]> = {};
  for (const q of questionsOf(ev)) {
    if (!(q.question in answers)) continue;
    // Longest label first: "Yes, keep both" before "Yes".
    const labels = q.options.map((o) => o.label).filter(Boolean).sort((x, y) => y.length - x.length);
    const parts = str(answers[q.question]).split(", ");
    const picks: string[] = [];
    for (let i = 0; i < parts.length; ) {
      const l = labels.find((l) => parts.slice(i, i + l.split(", ").length).join(", ") === l);
      if (l) picks.push(l);
      i += l ? l.split(", ").length : 1;
    }
    out[q.question] = picks;
  }
  return out;
}

/** A denial's answer: Claude reads the reason. */
export function denyResponse(reason: string): Record<string, unknown> {
  return { behavior: "deny", message: reason.trim() || "The person denied this." };
}

/** One question of an AskUserQuestion card. */
export type Question = { question: string; header: string; multi: boolean; options: { label: string; description: string; preview: string }[] };

export function questionsOf(ev: Ev): Question[] {
  const qs = Array.isArray(ev.questions) ? ev.questions : [];
  return qs.map((q) => {
    const o = obj(q);
    return {
      question: str(o.question),
      header: str(o.header),
      multi: !!o.multiSelect,
      options: (Array.isArray(o.options) ? o.options : []).map((x) => {
        const p = obj(x);
        return { label: str(p.label), description: str(p.description), preview: str(p.preview) };
      }),
    };
  });
}

/** An AskUserQuestion's answer: its input back, with each question's pick
 *  (a multi-select's picks joined, as Claude Code's own answer does). Null
 *  while a question has no pick. */
export function questionResponse(ev: Ev, picks: Record<string, string[]>): Record<string, unknown> | null {
  const answers: Record<string, string> = {};
  for (const q of questionsOf(ev)) {
    const p = (picks[q.question] ?? []).map((s) => s.trim()).filter(Boolean);
    if (!p.length) return null;
    answers[q.question] = p.join(", ");
  }
  return { behavior: "allow", updatedInput: { ...obj(ev.input), answers } };
}

/** A typed answer with the files attached to it: Claude reads them by path. */
export function answerWithFiles(text: string, files: string[]): string {
  if (!files.length) return text.trim();
  const at = `[attached file${files.length > 1 ? "s" : ""}: ${files.join("; ")}]`;
  return text.trim() ? `${text.trim()} ${at}` : at;
}

/** How many questions on a question card have at least one pick so far. */
export function answeredCount(ev: Ev, picks: Record<string, string[]>): { done: number; total: number } {
  const qs = questionsOf(ev);
  let done = 0;
  for (const q of qs) if ((picks[q.question] ?? []).some((s) => s.trim())) done++;
  return { done, total: qs.length };
}

/** The waiting card number keys answer: the oldest. */
export function oldestWaiting(c: Chat): string | null {
  for (const id of c.pending.keys()) return id;
  return null;
}

/** Reasons an ACP relay gives a "completed" turn that did not do the work. */
const CUT_SHORT = new Set(["refusal", "max_turn_requests", "max_tokens"]);

/** A sailor's word for each tool Claude may be running. */
export const BUSY_WORDS: Record<string, string> = {
  Grep: "Sweeping the light", Glob: "Sweeping the light",
  Read: "Reading the charts",
  Edit: "Shaping the hull", MultiEdit: "Shaping the hull", NotebookEdit: "Shaping the hull",
  Write: "Laying planks",
  Bash: "Hauling anchor",
  WebFetch: "Hailing the shore", WebSearch: "Scanning the horizon",
  Agent: "Sending a crew ashore", Task: "Sending a crew ashore",
  TodoWrite: "Checking the manifest",
};

/** What Claude is doing now, for the status line's word and its scene
 *  (chat_sea_model.ts): "tool" is the newest tool still running, `tool` its
 *  name; "think" and "write" a thought or a reply still coming. */
export type BusyStep = { at: "compact" | "retry" | "tool" | "think" | "write" | "sail"; tool: string };

export function busyStep(c: Chat): BusyStep {
  if (c.status === "compacting") return { at: "compact", tool: "" };
  if (c.status.startsWith("retrying")) return { at: "retry", tool: "" };
  let tool = "";
  for (const key of c.open) {
    const e = c.index.get(key);
    if (e?.it.k === "tool" && !e.it.result && !e.it.ended) tool = e.it.name;
  }
  if (tool) return { at: "tool", tool };
  for (let i = c.items.length - 1; i >= 0; i--) {
    const it = c.items[i];
    if (it.k === "user") break;
    if (it.k === "thinking" && !it.done) return { at: "think", tool: "" };
    if (it.k === "text" && !it.done) return { at: "write", tool: "" };
  }
  return { at: "sail", tool: "" };
}

/** The status line's word while a turn runs. Compacting and a retry say so
 *  plainly; otherwise the newest tool still running names it, then a
 *  thought still coming ("Plotting a course"), then "Under way". */
export function busyWord(c: Chat, step: BusyStep = busyStep(c)): string {
  switch (step.at) {
    case "compact": return "Compacting";
    case "retry": return retryWord(c.status, c.retryWhy);
    case "tool": return (Object.hasOwn(BUSY_WORDS, step.tool) && BUSY_WORDS[step.tool]) || (step.tool.startsWith("mcp__") ? "Signalling another ship" : "Under way");
    case "think": return "Plotting a course";
    case "write": return "Writing the log";
    default: return "Under way";
  }
}

/** The oldest waiting card (pinned above the composer) and how many wait
 *  in total, or null when nothing waits or the relay is gone. */
export function pinnedWaiting(c: Chat): { id: string; ev: Ev; count: number } | null {
  if (c.gone) return null;
  const id = oldestWaiting(c);
  if (!id) return null;
  const ev = c.pending.get(id);
  return ev ? { id, ev, count: c.pending.size } : null;
}

/** Where a waiting card sits in the pending queue (0 = pinned now), or null
 *  when it is not waiting or the relay is gone. */
export function waitingPosition(c: Chat, id: string): { index: number; total: number } | null {
  if (c.gone || !c.pending.has(id)) return null;
  let index = 0;
  for (const k of c.pending.keys()) {
    if (k === id) return { index, total: c.pending.size };
    index++;
  }
  return null;
}

/** A hook's refusal, split for its card: the hook event and tool it ran
 *  on ("PreToolUse:Bash"), and what the hook said. */
export function hookParts(reason: string): { on: string; message: string } {
  const m = /^([A-Za-z]+(?::[^\s]+)?) hook (?:error|blocked|denied)?:?\s*([\s\S]*)$/.exec(reason.trim());
  return m ? { on: m[1], message: m[2].trim() } : { on: "", message: reason.trim() };
}

/** Who refused a call, as its folded row says it: our own two guards by
 *  name, else the hook's event. */
export function refusedBy(h: { on: string; message: string }): string {
  if (/deep-plan gate \[/.test(h.message)) return "deep-plan gate";
  if (/\bbash-guard\b/.test(h.message)) return "bash-guard";
  return h.on ? `${h.on} hook` : "a hook";
}

type HookChip = Extract<Item, { k: "hooks" }>["chips"][number];

/** A hook's label: Claude names one by its event (PreToolUse:Bash, Stop),
 *  so the event is said once. */
export function hookLabel(c: HookChip): string {
  return c.name === c.event || c.name.startsWith(`${c.event}:`) ? c.name : `${c.event} · ${c.name}`;
}

/** A row of hooks as drawn: one chip per label, with how many ran, since
 *  every plugin hooked on one event reports on its own (four plugins on
 *  PreToolUse are four hook lines for one call). Failures are a chip of
 *  their own. `skip` is a label a refused call's card already shows. */
export function hookGroups(chips: HookChip[], skip = ""): { label: string; n: number; bad: boolean; lines: string[] }[] {
  const out = new Map<string, { label: string; n: number; bad: boolean; lines: string[] }>();
  for (const c of chips) {
    const label = hookLabel(c);
    if (label === skip) continue;
    const bad = !!c.outcome && c.outcome !== "success";
    const at = `${bad ? "!" : ""}${label}`;
    const g = out.get(at) ?? { label, n: 0, bad, lines: [] };
    g.n++;
    g.lines.push(`Hook ${c.name} on ${c.event}: ${c.outcome || "running"}`);
    out.set(at, g);
  }
  return [...out.values()];
}

/** The hook a refused call's card already names, when `items[i]` is the hooks
 *  row right after that call: its chip would say it twice. */
export function refusedHookAt(items: Item[], i: number): string {
  const t = i > 0 ? items[i - 1] : undefined;
  if (t?.k !== "tool" || !isRefusedTool(t)) return "";
  return refusalParts(t.hook!).on;
}

/** The hook a refused call's card already names, when `row` is the hooks
 *  row right after that call: its chip would say it twice. */
export function refusedHook(c: Chat, row: Item): string {
  return refusedHookAt(c.items, c.items.indexOf(row));
}

// ---- turns: group each turn as one unit ----

const DONE_TASKS = new Set(["completed", "failed", "killed", "stopped"]);

/** Whether a hook or Claude Code refused this tool call (it draws its own
 *  refusal card). */
export function isRefusedTool(t: Tool): boolean {
  return !!(t.hook && t.hook.decision !== "allow" && t.hook.decision !== "approve");
}

/** Whether this tool call is a subagent or background task that is still running. */
export function isRunningTask(t: Tool): boolean {
  return !!(t.task && !DONE_TASKS.has(t.task.status));
}

/** Whether this tool call is still at work: no result yet, or a subagent or
 *  background command that runs on after its call returned. */
export function isInFlight(t: Tool): boolean {
  return toolState(t).cls === "run";
}

/** Whether a card is a settled, allowed permission notice (no longer asks for
 *  an answer, and not a denial): it folds into the turn's activity row. */
export function isSettledAllowedPermission(it: Item): boolean {
  return it.k === "card" && it.ev.kind === "permission" && it.state === "answered" && it.answer?.behavior === "allow";
}

/** Whether an entry belongs inside a turn's folded activity row. Cards that
 *  ask for an answer, denials, hook-deny cards, running subagents, replies,
 *  diff cards and notes stay at top level outside the fold. */
export function isActivityItem(it: Item, keepOut?: (it: Item) => boolean): boolean {
  if (keepOut?.(it)) return false;
  if (it.k === "thinking" || it.k === "hooks") return true;
  if (isSettledAllowedPermission(it)) return true;
  if (it.k === "tool") return !isRefusedTool(it) && !isRunningTask(it);
  return false;
}

/** One entry in a turn's visible body: either a top-level Item, or a workflow
 *  card promoted out of an activity tool call (while the raw tool row stays
 *  folded inside `activity`). */
export type TurnBodyEntry = Item | { k: "out"; key: string; item: Tool };

/** One turn in the feed: the prompt (when one started it), one folded activity
 *  group for everything Claude did along the way (tools, hooks, thinking), and
 *  the entries that stay visible outside the fold. */
export type Turn = {
  k: "turn";
  /** Stable key for the turn container and its activity fold. */
  key: string;
  user: Extract<Item, { k: "user" }> | null;
  /** Tool calls, hooks, thinking and settled allowed permissions folded into
   *  this turn's activity row. */
  activity: Item[];
  /** Top-level entries in this turn (replies, cards, refusals, running
   *  subagents, promoted workflow cards, visual cards, notes, diff card, end). */
  body: TurnBodyEntry[];
  /** Index in `body` where the folded activity row sits: where the first
   *  visible activity happened, never after the turn's diff card or end line. */
  activityAt: number;
};

/** One top-level block of the feed: a turn unit, or a feed-level separator. */
export type FeedUnit = Turn | Extract<Item, { k: "resumed" | "gap" | "compact" | "raw" }>;

/** Group a flat feed into turn units. Pure: the caller may pass `breaks`
 *  (keys where a new turn began after a turn_end with no user message),
 *  `keepOut` (entries that stay completely outside the fold, like visuals),
 *  and `outCard` (activity tools whose workflow card stays outside the fold
 *  while the raw tool call folds into `activity`). */
export function groupTurns(
  items: Item[],
  opts?: { breaks?: Set<string>; keepOut?: (it: Item) => boolean; outCard?: (it: Item) => boolean },
): FeedUnit[] {
  const breaks = opts?.breaks;
  const keepOut = opts?.keepOut;
  const outCard = opts?.outCard;
  const out: FeedUnit[] = [];
  let cur: Turn | null = null;
  let hasActAt = false;

  const finish = () => {
    if (!cur) return;
    // Never place the activity row below the turn's diff card or end line.
    const tail = cur.body.findIndex((x) => x.k === "ext" || x.k === "end");
    if (tail >= 0 && cur.activityAt > tail) cur.activityAt = tail;
    out.push(cur);
    cur = null;
    hasActAt = false;
  };

  const open = (key: string, user: Extract<Item, { k: "user" }> | null) => {
    finish();
    cur = { k: "turn", key: `turn:${key}`, user, activity: [], body: [], activityAt: 0 };
    hasActAt = false;
  };

  for (let i = 0; i < items.length; i++) {
    const it = items[i];
    if (it.k === "resumed" || it.k === "gap" || it.k === "compact" || it.k === "raw") {
      finish();
      out.push(it);
      continue;
    }
    if (it.k === "user") {
      open(it.key, it);
      continue;
    }
    if (!cur || breaks?.has(it.key)) open(it.key, null);
    if (isActivityItem(it, keepOut)) {
      if (!hasActAt) {
        // Ignore a hooks row that only repeats a preceding refusal card when
        // choosing where the activity row lands.
        const emptySkipped = it.k === "hooks" && hookGroups(it.chips, refusedHookAt(items, i)).length === 0;
        if (!emptySkipped) {
          cur!.activityAt = cur!.body.length;
          hasActAt = true;
        }
      }
      cur!.activity.push(it);
      if (it.k === "tool" && outCard?.(it)) {
        cur!.body.push({ k: "out", key: `out:${it.key}`, item: it });
      }
    } else {
      cur!.body.push(it);
    }
  }
  finish();
  return out;
}

/** Plain display name for a tool on the folded activity line. */
function activityToolName(name: string): string {
  if (name === "AskUserQuestion") return "Question";
  return name;
}

/** Whether a thinking item is finished with no kept text (redacted/empty). */
export function isEmptyThinking(it: Item): boolean {
  return it.k === "thinking" && it.done && !it.text.trim();
}

/** What a turn's folded activity row shows without being opened. */
export type ActivitySummary = {
  /** Number of steps (tool calls and thinking blocks). */
  steps: number;
  /** Number of visible hook runs. */
  hooks: number;
  /** Primary count label, e.g. "6 steps" or "Thinking". */
  head: string;
  /** Tool and thinking breakdown, e.g. "Bash, Read ×3, Edit". */
  detail: string;
  /** Target/command preview when the activity has a single tool step. */
  singleArg: string;
  /** Step running right now, when the turn is active. */
  live: { label: string; arg: string } | null;
  /** Live status word ("running", "waiting", "thinking…", etc.). */
  statusWord: string;
  /** True when the live row is blocked waiting on a permission/question card. */
  waiting: boolean;
  /** Failure summary, e.g. "1 failed", "1 step failed · Stop hook failed". */
  problem: string;
  /** Quiet status when everything succeeded, e.g. "hooks ok". */
  okNote: string;
  /** False when there is nothing that needs an activity row. */
  visible: boolean;
  /** True while a step, hook or turn is actively running or waiting. */
  running: boolean;
  /** True when any tool failed/refused/stopped or any hook failed. */
  bad: boolean;
  /** True when the activity is a single thinking block with no tools or visible hooks. */
  onlyThinking: boolean;
  /** The single active thinking item when `onlyThinking` is true, else null. */
  onlyThinkingItem: Extract<Item, { k: "thinking" }> | null;
};

/** Summarize a turn's folded activity items for its collapsed row. */
export function activitySummary(
  activity: Item[],
  opts?: {
    skippedHook?: (row: Item) => string;
    turnRunning?: boolean;
    status?: string;
    /** What a retry waits on (Chat.retryWhy). */
    retryWhy?: string;
    waitingCard?: boolean;
    /** Turn body entries, used to suppress a redundant 1-step wrapper when
     *  that single step is already shown as an outside card (Question, Bosun). */
    body?: TurnBodyEntry[];
    /** Whether a promoted workflow card for `t` is actually visible on screen. */
    outCardVisible?: (t: Tool) => boolean;
  },
): ActivitySummary {
  const counts = new Map<string, number>();
  const hasRealContent = activity.some((x) => x.k === "tool" || (x.k === "thinking" && (!x.done || !!x.text.trim())));
  let steps = 0;
  let tools = 0;
  let singleTool: Tool | null = null;
  let thinks = 0;
  let lastThink: Extract<Item, { k: "thinking" }> | null = null;
  let failedTools = 0;
  let refusedTools = 0;
  let stoppedTools = 0;
  let runningTool: Tool | null = null;
  let runningThink = false;
  let hooksTotal = 0;
  let hooksFailed = 0;
  const failedHookLabels = new Map<string, number>();
  let runningHook = "";
  let settledPerms = 0;

  for (const it of activity) {
    if (it.k === "tool") {
      steps++;
      tools++;
      singleTool = tools === 1 ? it : null;
      const disp = activityToolName(it.name);
      counts.set(disp, (counts.get(disp) ?? 0) + 1);
      if (isRefusedTool(it)) refusedTools++;
      else if (it.task) {
        const st = it.task.status;
        if (st === "failed") failedTools++;
        else if (st === "killed" || st === "stopped") stoppedTools++;
        else if (st !== "completed") runningTool = it;
      } else if (!it.result) {
        if (it.ended) stoppedTools++;
        else runningTool = it;
      } else if (it.result.error) {
        failedTools++;
      }
    } else if (it.k === "thinking") {
      // Drop finished empty/redacted thinking when the turn has real steps.
      if (hasRealContent && isEmptyThinking(it)) continue;
      steps++;
      thinks++;
      lastThink = it;
      if (!it.done) runningThink = true;
    } else if (it.k === "hooks") {
      const skip = opts?.skippedHook?.(it) ?? "";
      for (const g of hookGroups(it.chips, skip)) {
        hooksTotal += g.n;
        if (g.bad) {
          hooksFailed += g.n;
          failedHookLabels.set(g.label, (failedHookLabels.get(g.label) ?? 0) + g.n);
        }
      }
      for (const ch of it.chips) {
        const lbl = hookLabel(ch);
        if (lbl !== skip && !ch.outcome) runningHook = lbl;
      }
    } else if (it.k === "card") {
      settledPerms++;
    }
  }

  // Live step currently running (or waiting on a permission/question card).
  let live: { label: string; arg: string } | null = null;
  if (runningTool) {
    live = { label: activityToolName(runningTool.name), arg: toolSummary(runningTool.name, runningTool.input) };
  } else if (runningThink) {
    live = { label: "Thinking…", arg: "" };
  } else if (runningHook) {
    live = { label: `Running ${runningHook}…`, arg: "" };
  } else if (opts?.turnRunning) {
    const st = opts.status ?? "";
    const label = st === "compacting" ? "Compacting…" : st.startsWith("retrying") ? `${retryWord(st, opts.retryWhy ?? "")}…` : "Working…";
    live = { label, arg: "" };
  }
  const running = live !== null;
  const waiting = running && !!opts?.waitingCard;
  const statusWord = !running
    ? ""
    : waiting
      ? "waiting"
      : runningTool
        ? "running"
        : live
          ? live.label.toLowerCase()
          : "running";

  // Problems never go quiet; name the failing hook phase when one phase failed.
  const probs: string[] = [];
  if (failedTools) probs.push(hooksFailed ? `${failedTools} ${failedTools === 1 ? "step" : "steps"} failed` : `${failedTools} failed`);
  if (refusedTools) probs.push(`${refusedTools} refused`);
  if (hooksFailed) {
    if (failedHookLabels.size === 1) {
      const [lbl, n] = [...failedHookLabels.entries()][0];
      probs.push(n === 1 ? `${lbl} hook failed` : `${lbl} hooks failed ×${n}`);
    } else {
      probs.push(`${hooksFailed} hooks failed`);
    }
  }
  if (stoppedTools) probs.push(`${stoppedTools} stopped`);
  const problem = probs.join(" · ");
  const bad = probs.length > 0;

  // Suppress a redundant 1-step bar when that single completed step is already
  // shown as a visible outside card (a Question card or a visible workflow card).
  const body = opts?.body ?? [];
  const outVisible = opts?.outCardVisible ?? (() => true);
  const redundantSingle =
    !bad &&
    !running &&
    steps === 1 &&
    tools === 1 &&
    hooksTotal === 0 &&
    settledPerms === 0 &&
    !!singleTool &&
    ((singleTool.name === "AskUserQuestion" && body.some((x) => x.k === "card" && x.ev.kind === "question")) ||
      (body.some((x) => x.k === "out" && x.item.key === singleTool!.key) && outVisible(singleTool)));

  // Passing hooks alone (no steps, no failures) need no standalone footer bar,
  // even while one runs: a subagent's tool hooks start and finish many times a
  // second, and a bar drawn only while one runs blinks in and out, shifting
  // the feed. Hooks still show on any turn that has steps or failures.
  const visible = !redundantSingle && (steps > 0 || hooksFailed > 0 || settledPerms > 0);
  const onlyThinking = tools === 0 && hooksTotal === 0 && settledPerms === 0 && thinks === 1 && lastThink !== null;
  const onlyThinkingItem = onlyThinking ? lastThink : null;

  // Build breakdown list (tools in first-seen order, plus thinking unless thinking-only).
  const parts: string[] = [];
  for (const [name, n] of counts) parts.push(n > 1 ? `${name} ×${n}` : name);
  if (thinks > 0 && !onlyThinking) parts.push(thinks > 1 ? `thinking ×${thinks}` : "thinking");
  const MAX_PARTS = 4;
  const detail =
    parts.length > MAX_PARTS
      ? `${parts.slice(0, MAX_PARTS).join(", ")}, +${parts.length - MAX_PARTS} more`
      : parts.join(", ");

  // Single-step command/file preview when one tool ran (and no thinking mixed in).
  const singleArg = tools === 1 && thinks === 0 && singleTool ? toolSummary(singleTool.name, singleTool.input) : "";

  let head = "";
  if (onlyThinkingItem) {
    head = onlyThinkingItem.done ? "Thinking" : "Thinking…";
  } else if (steps > 0) {
    head = steps === 1 ? "1 step" : `${steps} steps`;
  } else if (hooksTotal > 0) {
    head = hooksTotal === 1 ? "1 hook" : `${hooksTotal} hooks`;
  } else if (settledPerms > 0) {
    head = settledPerms === 1 ? "1 permission" : `${settledPerms} permissions`;
  }

  const okNote = !bad && !running && hooksTotal > 0 ? (steps > 0 ? "hooks ok" : "ok") : "";

  return { steps, hooks: hooksTotal, head, detail, singleArg, live, statusWord, waiting, problem, okNote, visible, running, bad, onlyThinking, onlyThinkingItem };
}

// ---- the slash menu ----

export type SlashItem = { name: string; description: string; hint: string; terminal: boolean };

/** Commands Claude lists as terminal-only that answer headless all the
 *  same (a sweep of claude 2.1.337's built-ins). */
const HEADLESS_OK = new Set(["color", "reload-plugins", "doctor"]);
/** Commands headless claude lists but can't run: fast mode is off in the
 *  Agent SDK, and focus view is a terminal's. */
const TERMINAL_TOO = ["fast", "focus"];

/** Whether `name` runs only in a terminal: the chat swaps its pane to one
 *  for it, and back. */
export function needsTerminal(c: Chat, name: string): boolean {
  return !HEADLESS_OK.has(name) && (c.terminalOnly.includes(name) || TERMINAL_TOO.includes(name));
}

/** The chat's own /btw: a side question for the Bosun, not Claude. */
export const BTW: SlashItem = { name: "btw", description: "ask the Bosun on the side; Claude doesn't see it", hint: "<question>", terminal: false };

/** The chat's own /voyage: this chat's session feeds a voyage (Voyages, ⌘2). */
export const VOYAGE: SlashItem = { name: "voyage", description: "this chat's session feeds a voyage; no name lists them", hint: "[name]", terminal: false };

/** The chat's own /rename: rename this workspace (sticky across branches and plans). */
export const RENAME: SlashItem = { name: "rename", description: "rename this workspace (sticky across branches and plans)", hint: "<name>", terminal: false };

/** What sending `text` does when it is a slash command: "terminal" (the
 *  pane swaps to a terminal that runs it), "color" (it passes through and
 *  the workspace wears the color too), "rename" (/rename: renames this
 *  workspace in the app), "pill" (a bare /model or /effort,
 *  whose picker is the composer's pill), "bosun" (/btw: `args` is asked of
 *  the Bosun), "voyage" (/voyage: the session feeds voyage `args`, or the
 *  voyages are listed), or "send". */
export type SlashRoute = { kind: "send" | "terminal" | "color" | "rename" | "pill" | "bosun" | "voyage"; name: string; args: string };
export function slashRoute(c: Chat, text: string): SlashRoute {
  const m = /^\/([^\s]+)\s*([\s\S]*)$/.exec(text.trim());
  if (!m) return { kind: "send", name: "", args: "" };
  const [name, args] = [m[1], m[2].trim()];
  if (name === BTW.name) return { kind: "bosun", name, args };
  if (name === VOYAGE.name) return { kind: "voyage", name, args };
  if (name === RENAME.name) return { kind: "rename", name, args };
  if (needsTerminal(c, name)) return { kind: "terminal", name, args };
  if (name === "color" && args) return { kind: "color", name, args };
  if (!args && (name === "model" || name === "effort")) return { kind: "pill", name, args };
  return { kind: "send", name, args };
}

/** The commands and skills a box starting with "/" can mean: those whose
 *  name starts with what follows the slash first, then those containing
 *  it. Null when the box is not a bare command yet (no slash, or a space
 *  after the name). Commands that work only in a terminal say so. */
export function slashMatches(c: Chat, text: string, max = 12): SlashItem[] | null {
  const m = /^\/([^\s]*)$/.exec(text);
  if (!m) return null;
  const q = m[1].toLowerCase();
  // /btw, /voyage, and /rename are the chat's own, whatever claude says of them.
  const seen = new Set<string>([BTW.name, VOYAGE.name, RENAME.name]);
  const all: SlashItem[] = [BTW, VOYAGE, RENAME];
  for (const cmd of c.commands) {
    if (seen.has(cmd.name)) continue;
    seen.add(cmd.name);
    all.push({ name: cmd.name, description: cmd.description ?? "", hint: cmd.argument_hint ?? "", terminal: needsTerminal(c, cmd.name) });
  }
  for (const name of [...c.slash, ...c.terminalOnly]) {
    if (seen.has(name)) continue;
    seen.add(name);
    all.push({ name, description: "", hint: "", terminal: needsTerminal(c, name) });
  }
  const starts = all.filter((s) => s.name.toLowerCase().startsWith(q));
  const inside = all.filter((s) => !s.name.toLowerCase().startsWith(q) && s.name.toLowerCase().includes(q));
  return [...starts, ...inside].slice(0, max);
}

/** Remote Control after a remote event or a hello's remote field, from
 *  `was`: an empty state keeps the one before (an answer bringing only the
 *  link), and off drops the link. */
export function remoteFrom(e: Record<string, unknown> | null, was: Remote): Remote {
  if (!e) return was;
  const raw = typeof e.state === "string" ? e.state : "";
  const state = !raw ? was.state : raw === "ready" ? "connecting" : raw === "policy_disabled" ? "failed" : raw;
  const url = state === "off" ? "" : typeof e.url === "string" && e.url ? e.url : was.url;
  const detail = raw ? (typeof e.detail === "string" ? e.detail : raw === "policy_disabled" ? "your organization's policy turns Remote Control off" : "") : was.detail;
  return { state, url, detail };
}
