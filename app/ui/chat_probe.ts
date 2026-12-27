// node app/ui/chat_probe.ts — a chat pane's model (chat_model.ts) against
// the recorded sessions' golden events (app/crates/crew-core/tests/fixtures
// /chat/*.events.jsonl, made by crew-core's chat::model from real claude
// output), plus the relay's own lines: hello, sent, queued, answered,
// relay_gone. A pure module, which Node runs as TypeScript.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  apply, contextGauge, ownPrompts, recallStep, editBack, canEditQueued, compactOffer, answerWithFiles, oldRelay, settled, stableCut, textEdit, keyedDiff, toolShape, cardShape, nextPinned, REPIN_GAP, sleepWords, RELAY_PROTOCOL, clipOutput, composerKey, tokens, permissionChoices, denyResponse, oldestWaiting, pinnedWaiting, waitingPosition, answeredCount, questionsOf, questionResponse, hookParts, refusedBy, imageNote, imageSizeText, refusalParts, noVerdict, refusedTitle, hookGroups, refusedHook, answerWords, answerPicks, modelName, slashMatches, slashRoute, needsTerminal, modeName, PILL_MODES, pillModes, endText, infoTone, infoLabel, apiErrorText, fresh, heldLine, queueCount, noteText, senderName, toolDiff, toolState, toolSummary, localAside, asideEnd,
  groupTurns, activitySummary, isRefusedTool, isRunningTask, isActivityItem, busyWord, rawName, type Turn,
  type Chat, type Ev, type Item, type Tool,
} from "./chat_model.ts";
import { mdBlocks } from "./bosun_model.ts";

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
const texts = (c: Chat): string[] => c.items.filter((i) => i.k === "text").map((i) => (i as { text: string }).text);

// ---- every recorded session plays without a raw entry or a stray delta ----
for (const name of ["permission-turn", "interrupt-stream", "interrupt-permission", "hook-deny", "ask-question", "subagent", "workflow", "compact"]) {
  const c = play(golden(name));
  ok(`${name}: nothing falls through as raw`, !all(c.items).some((i) => i.k === "raw"), all(c.items).filter((i) => i.k === "raw"));
  ok(`${name}: every text and thinking block finished`, all(c.items).every((i) => (i.k !== "text" && i.k !== "thinking") || i.done));
  ok(`${name}: the turn is over`, !c.running, c.status);
  ok(`${name}: the session and model are known`, c.session !== "" && c.model !== "", [c.session, c.model]);
}

// ---- a permission turn: the tool card, its result, the card, the reply ----
{
  const c = play(golden("permission-turn"));
  const bash = tools(c).find((t) => t.name === "Bash");
  ok("permission: a Bash card with its command", !!bash && toolSummary("Bash", bash.input) === "touch chat-fixture.txt", bash?.input);
  ok("permission: its result came back", !!bash?.result && !bash.result.error);
  ok("permission: done", bash ? toolState(bash).word === "done" : false);
  const card = c.items.find((i) => i.k === "card");
  ok("permission: a card in the feed, waiting (the relay, not claude, says answered)", card?.k === "card" && card.state === "waiting" && c.pending.size === 1);
  ok("permission: the reply is the last text", texts(c).at(-1)?.startsWith("Done.") === true, texts(c));
  ok("permission: a completed turn draws no end line", !c.items.some((i) => i.k === "end"));
  ok("permission: commands from initialize", c.commands.length > 0 && c.slash.length > 0, [c.commands.length, c.slash.length]);
  // The relay's answer closes the card.
  apply(c, { op: "event", event: { seq: 100, kind: "answered", request_id: card!.k === "card" ? card.request_id : "", by: "page" } });
  ok("permission: answered closes the card and says by whom", card?.k === "card" && card.state === "answered" && card.by === "page" && c.pending.size === 0);
}

// ---- streaming: deltas grow one entry; the finished block replaces them ----
{
  const c = fresh();
  const d = (seq: number, text: string, kind = "text_delta") => apply(c, { op: "event", event: { seq, kind, message_id: "m1", index: 0, text } });
  d(0, "Hel");
  const ch = d(1, "lo");
  ok("stream: deltas append to one entry", c.items.length === 1 && (c.items[0] as { text: string }).text === "Hello" && !(c.items[0] as { done: boolean }).done);
  ok("stream: the change names that entry", ch.items.has("text:m1:0"));
  d(2, "Hello, world.", "text");
  ok("stream: the finished text replaces the deltas", c.items.length === 1 && (c.items[0] as { text: string }).text === "Hello, world." && (c.items[0] as { done: boolean }).done);
  const again = d(2, "x", "text");
  ok("stream: a seq already seen changes nothing", again.items.size === 0 && !again.state && (c.items[0] as { text: string }).text === "Hello, world.");
}

// ---- an interrupted stream: a Stop line; the next turn goes on ----
{
  const c = play(golden("interrupt-stream"));
  const end = c.items.find((i) => i.k === "end");
  ok("interrupt: the stopped turn says so", end?.k === "end" && endText(end.status, end.reason, end.result) === "Stopped.", end);
  ok("interrupt: the next turn's reply follows it", texts(c).at(-1) === "ok", texts(c));
}

// ---- a hook refused a command ----
{
  const c = play(golden("hook-deny"));
  const t = tools(c).find((x) => x.hook);
  ok("hook: the refused call carries the hook's reason", !!t && t.hook!.decision === "deny" && /DENYME/.test(t.hook!.reason), t?.hook);
  ok("hook: it reads as refused", t ? toolState(t).word === "refused by a hook" && toolState(t).cls === "bad" : false);
}

// ---- a question card ----
{
  const c = play(golden("ask-question"));
  const card = c.items.find((i) => i.k === "card");
  ok("question: a question card waits", card?.k === "card" && card.ev.kind === "question" && c.pending.size === 1);
  ok("question: the reply names the pick", texts(c).at(-1) === "Green.", texts(c));
}

// ---- a subagent: its steps nest under its call; its task says when it ends ----
{
  const evs = golden("subagent");
  const c = fresh();
  const upto = (n: number) => { for (const e of evs) if (e.seq <= n) apply(c, { op: "event", event: e }); };
  upto(12);
  const agent = tools(c).find((t) => t.name === "Agent")!;
  ok("subagent: its Bash call nests under the Agent card", agent.children.some((x) => x.k === "tool" && x.name === "Bash"), agent.children.map((x) => x.k));
  ok("subagent: running while its task runs, though its call returned", !!agent.result && toolState(agent).cls === "run", toolState(agent));
  ok("subagent: the feed's top level has no Bash card", !c.items.some((i) => i.k === "tool" && i.name === "Bash"));
  for (const e of evs) apply(c, { op: "event", event: e });
  ok("subagent: a task event with only its task id still finds the card", toolState(agent).word === "done · 1 tool", toolState(agent));
  ok("subagent: its later text nests too", agent.children.some((x) => x.k === "text"), agent.children.map((x) => x.k));
  ok("subagent: the summary is what it was asked", toolSummary("Agent", agent.input) !== "", agent.input);
}

// ---- compact: a compact line and the session's notes ----
{
  const c = play(golden("compact"));
  const cp = c.items.find((i) => i.k === "compact");
  ok("compact: a compact entry with its token counts", cp?.k === "compact" && cp.trigger === "manual" && cp.pre > 0, cp);
  const notes = c.items.filter((i) => i.k === "note").map((i) => noteText((i as { text: string }).text));
  ok("compact: the local command's output loses its tags", notes.includes("Compacted"), notes);
}

// ---- the relay's own lines: hello, sent, queued, held, gone, resumed ----
{
  const c = fresh();
  const h = apply(c, { op: "hello", next_seq: 0, running: false, queue: [], pending: [] });
  ok("hello: state changed, nothing drawn", h.state && h.items.size === 0);
  apply(c, { op: "event", event: { seq: 0, kind: "sent", id: "m0", text: "hi", sender: { name: "board" } } });
  ok("sent: a user entry with its sender, and a turn runs", c.items[0].k === "user" && (c.items[0] as { sender: string }).sender === "board" && c.running);
  apply(c, { op: "event", event: { seq: 1, kind: "queued", id: "q1", text: "next", held: false } });
  apply(c, { op: "event", event: { seq: 2, kind: "queued", id: "q2", text: "and this", held: false } });
  ok("queued: two chips", c.queue.length === 2 && !c.queue.some((q) => q.held));
  apply(c, { op: "event", event: { seq: 3, kind: "turn_end", status: "interrupted", reason: "aborted_streaming", duration_ms: 1, num_turns: 1 } });
  ok("stop: the queue stays, held", c.queue.length === 2 && c.queue.every((q) => q.held) && !c.running);
  ok("stop: the held line counts them", heldLine(c.queue) === "Stopped: these 2 messages wait until you send them or take them out.", heldLine(c.queue));
  apply(c, { op: "event", event: { seq: 4, kind: "queued", id: "q1", text: "next", held: true } });
  ok("queued again (the relay marks it held): one chip, not two", c.queue.length === 2);
  apply(c, { op: "event", event: { seq: 5, kind: "unqueued", id: "q1", sent: false } });
  ok("unqueued: the chip goes", c.queue.map((q) => q.id).join() === "q2");
  ok("held line for one", heldLine(c.queue) === "Stopped: this message waits until you send it or take it out.");
  ok("queue toggle: counts the held among the queued", queueCount([{ id: "a", text: "x", held: false }, { id: "b", text: "y", held: true }]) === "2 queued · 1 held");
  ok("queue toggle: no held, just the count", queueCount([{ id: "a", text: "x", held: false }]) === "1 queued");
  ok("queue toggle: an empty queue says nothing", queueCount([]) === "");
  apply(c, { op: "event", event: { seq: 6, kind: "permission", request_id: "r1", tool: "Bash", input: {}, description: "", suggestions: [] } });
  const gone = apply(c, { op: "relay_gone" });
  ok("gone: the chat says so, its waiting cards drop", gone.state && c.gone && c.pending.size === 0 && !c.running);
  const back = apply(c, { op: "hello", next_seq: 0, running: false, queue: [], pending: [] });
  ok("resumed: a new relay's hello marks the seam and keeps the feed", !c.gone && c.items.at(-1)?.k === "resumed" && back.items.size === 1 && c.last === -1);
  apply(c, { op: "event", event: { seq: 0, kind: "sent", id: "m0", text: "after resume" } });
  ok("resumed: its events from seq 0 are taken, not skipped", c.items.at(-1)?.k === "user" && (c.items.at(-1) as { text: string }).text === "after resume");
  // A second hello on the same relay (a re-attach) does not mark a seam.
  const n = c.items.length;
  apply(c, { op: "hello", next_seq: 5, running: false, queue: [{ id: "q9", text: "kept", held: true }], pending: [] });
  ok("re-attach: no seam, the queue from the hello", c.items.length === n && c.queue[0]?.id === "q9" && c.queue[0].held);
}

// ---- a resumed session's earlier turns, from its transcript ----
{
  const earlier = (from: number): Ev[] => [
    { seq: from, kind: "history", phase: "start", session_id: "s1", turns: 1, earlier: 3 },
    { seq: from + 1, kind: "sent", id: "h1", text: "an old prompt" },
    { seq: from + 2, kind: "text", message_id: "m1", index: 0, text: "an old reply" },
    { seq: from + 3, kind: "turn_end", status: "completed", reason: "history", duration_ms: 0, num_turns: 0 },
    { seq: from + 4, kind: "history", phase: "end", session_id: "s1", turns: 1 },
  ];
  const c = fresh();
  apply(c, { op: "hello", next_seq: 5, running: false, queue: [], pending: [] });
  for (const e of earlier(0)) apply(c, { op: "event", event: e });
  const ks = c.items.map((i) => i.k).join();
  ok("history: an empty page draws the earlier turns between two seams", ks === "resumed,user,text,resumed", ks);
  const first = c.items[0] as { text?: string };
  ok("history: the first seam says they are earlier, and how many are left out", first.text === "Earlier in this session · 3 older turns not shown", first.text);
  ok("history: the earlier turn is closed, nothing runs", !c.running && !c.skipping);
  // The relay restarts on the same session: the page has the feed already.
  apply(c, { op: "relay_gone" });
  apply(c, { op: "hello", next_seq: 0, running: false, queue: [], pending: [] });
  const n = c.items.length;
  for (const e of earlier(0)) apply(c, { op: "event", event: e });
  ok("history: a page that has the feed skips them, no duplicate turns", c.items.length === n && !c.skipping, c.items.map((i) => i.k));
  apply(c, { op: "event", event: { seq: 5, kind: "sent", id: "m1", text: "new" } });
  ok("history: events after the end bound draw again", c.items.at(-1)?.k === "user");
  // A replay cut between the bounds: the next hello stops the skipping.
  apply(c, { op: "event", event: { seq: 6, kind: "history", phase: "start", session_id: "s1", turns: 1 } });
  apply(c, { op: "hello", next_seq: 9, running: false, queue: [], pending: [] });
  const m = c.items.length;
  apply(c, { op: "event", event: { seq: 7, kind: "sent", id: "h1", text: "old" } });
  apply(c, { op: "event", event: { seq: 8, kind: "history", phase: "end", session_id: "s1", turns: 1 } });
  ok("history: the same relay re-attached mid-skip goes on skipping to the end bound", c.items.length === m && !c.skipping, c.items.map((i) => i.k));
  apply(c, { op: "event", event: { seq: 9, kind: "history", phase: "start", session_id: "s1", turns: 1 } });
  apply(c, { op: "relay_gone" });
  apply(c, { op: "hello", next_seq: 0, running: false, queue: [], pending: [] });
  ok("history: a new relay clears a skip the end bound never closed", !c.skipping, c.skipping);
  apply(c, { op: "event", event: { seq: 0, kind: "history", phase: "start", session_id: "s1", turns: 1 } });
  apply(c, { op: "hello", next_seq: 50, replay_from: 40, running: false, queue: [], pending: [] });
  ok("history: a gap in the replay (the end bound may be in it) clears the skip", !c.skipping && c.items.at(-1)?.k === "gap", c.skipping);
  const d = fresh();
  apply(d, { op: "hello", next_seq: 2, running: false, queue: [], pending: [] });
  apply(d, { op: "event", event: { seq: 0, kind: "history", phase: "start", session_id: "s1", turns: 1, partial: true } });
  ok("history: a cut read says older turns exist, uncounted", (d.items[0] as { text?: string }).text === "Earlier in this session · older turns not shown", d.items[0]);
}

// ---- an API retry is a quiet status, not a raw entry ----
{
  const c = fresh();
  apply(c, { op: "hello", next_seq: 0 });
  const ch = apply(c, { op: "event", event: { seq: 0, kind: "api_retry", attempt: 2, max_retries: 10, retry_delay_ms: 1200, error_status: 529 } } as Line);
  ok("api_retry: no feed entry, the status says which try", ch.items.size === 0 && c.items.length === 0 && c.status === "retrying · attempt 2 of 10" && c.running);
  apply(c, { op: "event", event: { seq: 1, kind: "status", status: "requesting" } } as Line);
  ok("api_retry: the next status replaces it", c.status === "requesting");
}

// ---- a retry says what it waits on; an API error reads in plain words ----
{
  const c = fresh();
  apply(c, { op: "hello", next_seq: 0 });
  let seq = 0;
  const ev = (kind: string, f: Record<string, unknown> = {}) => apply(c, { op: "event", event: { seq: seq++, kind, ...f } } as Line);
  ev("sent", { id: "u1", text: "hi" });
  ev("api_retry", { attempt: 2, max_retries: 10, retry_delay_ms: 1200, error_status: 529, error: "overloaded" });
  ok("api_retry: an overloaded API is named in the status line", busyWord(c) === "API overloaded · retrying, attempt 2 of 10", busyWord(c));
  ev("api_retry", { attempt: 3, max_retries: 10, retry_delay_ms: 500, error: "unknown", waited_ms: 90000 });
  ok("api_retry: a stall says it waits for the API", busyWord(c) === "Waiting for API response · retrying, attempt 3 of 10", busyWord(c));
  ev("api_retry", { attempt: 4, max_retries: 10, retry_delay_ms: 500 });
  ok("api_retry: one that says nothing is a bare retry", busyWord(c) === "Retrying · attempt 4 of 10", busyWord(c));
  ev("message_start", { message_id: "m" });
  ok("api_retry: a reply starting clears it", c.status === "" && c.retryWhy === "" && busyWord(c) === "Under way", c.status);
  // Claude gives up: one line in plain words, and the turn's end adds none.
  const raw = 'API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"},"request_id":"req_1"}';
  ev("api_error", { error: "overloaded", status: 529, text: raw });
  ev("turn_end", { status: "failed", reason: "success", result: raw, api_error_status: 529 });
  const ends = c.items.filter((i) => i.k === "end");
  const e0 = ends[0] as Extract<Item, { k: "end" }>;
  ok("api_error: one line for the error and the failed turn", ends.length === 1 && !c.running && !c.apiError, ends);
  ok("api_error: it reads in plain words", endText(e0.status, e0.reason, e0.result, e0.code) === "Claude's API is overloaded (529).", endText(e0.status, e0.reason, e0.result, e0.code));
  // The next turn's own failure is not swallowed, and a result alone is tidied too.
  ev("sent", { id: "u2", text: "again" });
  ev("turn_end", { status: "failed", reason: "success", result: 'API Error: 500 {"type":"error","error":{"type":"api_error","message":"Internal server error"}}', api_error_status: 500 });
  const e1 = c.items.filter((i) => i.k === "end")[1] as Extract<Item, { k: "end" }>;
  ok("api_error: a result without the event still reads plainly", !!e1 && endText(e1.status, e1.reason, e1.result, e1.code) === "The API had a server error (500): Internal server error", e1);
  ok("api_error: Claude Code's own wording stands", apiErrorText("authentication_failed", 401, "Invalid API key · Please run /login") === "Invalid API key · Please run /login");
  ok("api_error: a bare status still names the kind", apiErrorText("", 0, "API Error: 429") === "The API rate limit was hit (429).", apiErrorText("", 0, "API Error: 429"));
  ok("end: a usage limit keeps its words", endText("limited", "", "Claude usage limit reached.") === "Usage limit reached: Claude usage limit reached.");
  // A subagent's API error sits under its call and ends no turn.
  ev("sent", { id: "u3", text: "go" });
  ev("tool_call", { id: "t1", name: "Agent", input: {}, message_id: "m3" });
  ev("api_error", { error: "server_error", status: 500, text: "API Error: 500", parent: "t1" });
  const t = c.items.find((i) => i.k === "tool") as Tool;
  ok("api_error: a subagent's stays under its call", t.children.length === 1 && t.children[0].k === "end" && !c.apiError, t.children);
  // A subagent's message leaves the main thread's retry status alone.
  ev("api_retry", { attempt: 1, max_retries: 10, retry_delay_ms: 500, error_status: 529 });
  ev("message_start", { message_id: "sub", parent: "t1" });
  ok("api_retry: a subagent's reply does not clear the main thread's retry", c.status.startsWith("retrying") && c.retryWhy === "API overloaded", c.status);
  // An API error, then a turn that fails for another reason: both lines show.
  const before = c.items.filter((i) => i.k === "end").length;
  ev("api_error", { error: "server_error", status: 500, text: "API Error: 500" });
  ev("turn_end", { status: "failed", reason: "error_max_turns", result: "Reached max turns" });
  ok("api_error: a turn that failed for another reason keeps its end line", c.items.filter((i) => i.k === "end").length === before + 2, c.items.slice(-2));
}

// ---- a relay restarted while the page looked away: its start time says so ----
{
  const c = fresh();
  apply(c, { op: "hello", next_seq: 0, started: 111 });
  apply(c, { op: "event", event: { seq: 0, kind: "sent", id: "m0", text: "one" } } as Line);
  apply(c, { op: "event", event: { seq: 5, kind: "sent", id: "m1", text: "two" } } as Line);
  const same = apply(c, { op: "hello", next_seq: 9, started: 111 });
  ok("same start time: a re-attach, no seam", same.items.size === 0 && c.last === 5);
  const other = apply(c, { op: "hello", next_seq: 9, started: 222 });
  ok("another start time past the page's last seq: a new relay, seam and replay from 0", other.items.size === 1 && c.items.at(-1)?.k === "resumed" && c.last === -1);
}

// ---- a resumed relay numbers from 0: no entry's key repeats ----
{
  const c = fresh();
  const ev = (seq: number, kind: string, x: Record<string, unknown> = {}) => apply(c, { op: "event", event: { seq, kind, ...x } });
  apply(c, { op: "hello", next_seq: 0 });
  ev(0, "note", { text: "first note" });
  ev(1, "turn_end", { status: "interrupted", reason: "", duration_ms: 1, num_turns: 1 });
  apply(c, { op: "relay_gone" });
  apply(c, { op: "hello", next_seq: 0 });
  ev(0, "note", { text: "second note" });
  ev(1, "turn_end", { status: "interrupted", reason: "", duration_ms: 1, num_turns: 1 });
  const keys = c.items.map((i) => i.key);
  ok("resume: every entry keeps its own key", new Set(keys).size === keys.length, keys);
  ok("resume: both notes stay in the feed", c.items.filter((i) => i.k === "note").length === 2);
}

// ---- the relay goes: nothing from the old claude reads as live ----
{
  const c = fresh();
  const ev = (seq: number, kind: string, x: Record<string, unknown> = {}) => apply(c, { op: "event", event: { seq, kind, ...x } });
  ev(0, "tool_call", { id: "b1", name: "Bash", input: { command: "make" }, message_id: "m" });
  ev(1, "text_delta", { message_id: "m", index: 1, text: "half a rep" });
  ev(2, "permission", { request_id: "r1", tool: "Bash", input: {}, description: "", suggestions: [] });
  const ch = apply(c, { op: "relay_gone" });
  const card = c.items.find((i) => i.k === "card");
  ok("gone: the running call reads stopped", toolState(tools(c)[0]).word === "stopped");
  ok("gone: the half-streamed text is no longer streaming", all(c.items).every((i) => i.k !== "text" || i.done));
  ok("gone: the waiting card is withdrawn", card?.k === "card" && card.state === "withdrawn");
  ok("gone: all three redraw", ch.items.size === 3, [...ch.items]);
}
{
  const c = fresh();
  const ev = (seq: number, kind: string, x: Record<string, unknown> = {}) => apply(c, { op: "event", event: { seq, kind, ...x } });
  ev(0, "tool_call", { id: "a1", name: "Agent", input: { description: "look" }, message_id: "m" });
  ev(1, "task", { phase: "started", task_id: "t1", tool_use_id: "a1" });
  ev(2, "background", { count: 1, tasks: [] });
  apply(c, { op: "relay_gone" });
  ok("gone: a running subagent reads stopped", toolState(tools(c)[0]).word === "stopped", toolState(tools(c)[0]));
  ok("gone: nothing runs in the background", c.background === 0);
}

// ---- a re-attach after the relay dropped events: a gap, and its cards ----
{
  const c = fresh();
  apply(c, { op: "hello", next_seq: 0 });
  apply(c, { op: "event", event: { seq: 0, kind: "note", text: "kept" } });
  const pend = { seq: 7, kind: "question", request_id: "q7", questions: [], input: {} };
  apply(c, { op: "hello", next_seq: 20, replay_from: 9, pending: [pend] });
  ok("gap: the feed marks the events it never saw", c.items.some((i) => i.k === "gap") && !c.items.some((i) => i.k === "resumed"), c.items.map((i) => i.k));
  ok("gap: a card still waiting gets drawn", c.items.some((i) => i.k === "card" && i.request_id === "q7"));
  apply(c, { op: "event", event: { seq: 9, kind: "note", text: "after the gap" } });
  ok("gap: the replay's first event is taken", (c.items.at(-1) as { text?: string }).text === "after the gap");
}

// ---- a reload: a waiting card the replay brings lands in its place ----
{
  const c = fresh();
  const card = { seq: 2, kind: "permission", request_id: "p2", tool: "Bash", input: { command: "touch x" } };
  apply(c, { op: "hello", next_seq: 3, replay_from: 0, pending: [card] });
  ok("reload: no card before the replay", !c.items.some((i) => i.k === "card"));
  apply(c, { op: "event", event: { seq: 0, kind: "sent", id: "m0", text: "make the fixture" } } as Line);
  apply(c, { op: "event", event: { seq: 1, kind: "tool_call", id: "b1", name: "Bash", input: { command: "touch x" }, message_id: "m" } } as Line);
  apply(c, { op: "event", event: card } as Line);
  const ks = c.items.map((i) => i.k);
  ok("reload: the card comes after the message and the call, once", ks.join() === "user,tool,card", ks);
}

// ---- the status line's running word follows what Claude is doing ----
{
  const c = fresh();
  const ev = (seq: number, e: Record<string, unknown>) => apply(c, { op: "event", event: { seq, ...e } } as Line);
  ev(0, { kind: "sent", id: "u", text: "go" });
  ok("busy: a turn with nothing running yet is under way", busyWord(c) === "Under way", busyWord(c));
  ev(1, { kind: "thinking_delta", message_id: "m", index: 0, text: "hm" });
  ok("busy: a thought still coming plots a course", busyWord(c) === "Plotting a course", busyWord(c));
  ev(2, { kind: "thinking", message_id: "m", index: 0, text: "hm" });
  ev(3, { kind: "tool_call", id: "g", name: "Grep", input: { pattern: "x" }, message_id: "m" });
  ok("busy: a running search sweeps the light", busyWord(c) === "Sweeping the light", busyWord(c));
  ev(4, { kind: "tool_result", tool_use_id: "g", content: "", is_error: false });
  ev(5, { kind: "tool_call", id: "w", name: "mcp__x__y", input: {}, message_id: "m" });
  ok("busy: an MCP tool signals another ship", busyWord(c) === "Signalling another ship", busyWord(c));
  ev(6, { kind: "tool_result", tool_use_id: "w", content: "", is_error: false });
  ok("busy: a finished tool no longer names the word", busyWord(c) === "Under way", busyWord(c));
  ev(7, { kind: "status", status: "compacting" });
  ok("busy: compacting says so plainly", busyWord(c) === "Compacting");
}

// ---- a line the relay could not read is labelled by what it calls itself ----
ok("rawName: a system line gives its subtype", rawName(`{"type":"system","subtype":"brand_new"}`) === "brand_new");
ok("rawName: a typed line gives its type", rawName(`{"type":"brand_new_thing"}`) === "brand_new_thing");
ok("rawName: not JSON gives nothing", rawName("not json") === "");
ok("rawName: a JSON string gives nothing", rawName(`"hi"`) === "");

// ---- a streaming reply's finished part draws the same as the whole ----
{
  const reply = [
    "Here is the plan.", "", "## Steps", "", "1. Read the file", "", "2. Change it", "   with care", "",
    "3. Then:", "   - nested one", "", "     more under it", "   - nested two", "", "   back in three", "",
    "```ts", "const a = 1;", "", "const b = 2;", "```", "", "| a | b |", "|---|---|", "| 1 | 2 |", "",
    "Done, and **checked**.", "", "Last para",
  ].join("\n");
  let same = true;
  let bad = "";
  for (let i = 0; i <= reply.length; i++) {
    const text = reply.slice(0, i);
    const cut = stableCut(text);
    const split = JSON.stringify([...mdBlocks(text.slice(0, cut)), ...mdBlocks(text.slice(cut))]);
    if (cut > text.length || split !== JSON.stringify(mdBlocks(text))) {
      same = false;
      bad = JSON.stringify(text.slice(Math.max(0, cut - 20), cut + 20));
      break;
    }
  }
  ok("stream: every prefix splits where both halves draw as the whole", same, bad);
  // Inside a fence, a blank line is no cut, nor a ~~~ line a fence.
  const inFence = reply.slice(0, reply.indexOf("const b") + 3);
  ok("stream: no cut inside a code fence", stableCut(inFence) <= inFence.indexOf("```ts"), String(stableCut(inFence)));
  const tilde = "Intro.\n\n```\n~~~\n\nx\n```\n\nAfter.";
  let tildeSame = true;
  for (let i = 0; i <= tilde.length; i++) {
    const s = tilde.slice(0, i);
    const k = stableCut(s);
    if (JSON.stringify([...mdBlocks(s.slice(0, k)), ...mdBlocks(s.slice(k))]) !== JSON.stringify(mdBlocks(s))) tildeSame = false;
  }
  ok("stream: a ~~~ line inside a backtick fence is no fence", tildeSame);
  ok("stream: a finished reply has a cut", stableCut(reply) > 0);
}

// ---- a stop ends the calls still waiting: they read as stopped ----
{
  const c = fresh();
  apply(c, { op: "event", event: { seq: 0, kind: "tool_call", id: "b1", name: "Bash", input: { command: "sleep 9" }, message_id: "m" } });
  ok("stop: a call without its result runs", toolState(tools(c)[0]).word === "running");
  const ch = apply(c, { op: "event", event: { seq: 1, kind: "turn_end", status: "interrupted", reason: "", duration_ms: 1, num_turns: 1 } });
  ok("stop: then it reads stopped, and its card redraws", toolState(tools(c)[0]).word === "stopped" && ch.items.has("tool:b1"), toolState(tools(c)[0]));
}
ok("tokens: short counts", tokens(950) === "950" && tokens(27_400) === "27k" && tokens(1_230_000) === "1.2M");

// ---- a permission card's choices, from the recorded request ----
{
  const c = play(golden("permission-turn"));
  const ev = [...c.pending.values()][0];
  const ch = permissionChoices(ev);
  ok("permission: Allow first, Deny last", ch[0].label === "Allow" && ch.at(-1)!.deny === true, ch.map((x) => x.label));
  const rule = ch.find((x) => x.label.startsWith("Always allow Bash("));
  ok("permission: a rule says the rule and where it is saved", rule?.label === "Always allow Bash(touch chat-fixture.txt)" && rule.detail === "saved in .claude/settings.local.json", rule);
  ok("permission: Always allow sends that suggestion back", JSON.stringify((rule!.response as { updatedPermissions: unknown[] }).updatedPermissions[0]) === JSON.stringify((ev.suggestions as unknown[])[0]));
  ok("permission: a directory is for this session", ch.some((x) => x.label === "Always allow in /work" && x.detail === "for this session"));
  const mode = ch.find((x) => x.mode);
  ok("permission: accept-edits sets the mode pill", mode?.mode === "acceptEdits" && mode.label === "Allow, then accept edits", mode);
  ok("permission: Allow sends the input back unchanged", JSON.stringify(ch[0].response) === JSON.stringify({ behavior: "allow", updatedInput: ev.input }));
  ok("deny: the reason goes to Claude", JSON.stringify(denyResponse(" not that file ")) === JSON.stringify({ behavior: "deny", message: "not that file" }));
  ok("deny: a blank reason still says why", (denyResponse("").message as string).length > 0);
  ok("number keys answer the oldest waiting card", oldestWaiting(c) === ev.request_id);
}

// ---- a question card's answer ----
{
  const c = play(golden("ask-question"));
  const ev = c.items.find((i) => i.k === "card")!;
  const e = ev.k === "card" ? ev.ev : ({} as Ev);
  const qs = questionsOf(e);
  ok("question: its options", qs[0].options.map((o) => o.label).join() === "Red,Green" && !qs[0].multi);
  ok("question: no pick, no answer", questionResponse(e, {}) === null);
  const r = questionResponse(e, { "Which colour do you want?": ["Green"] }) as { updatedInput: { answers: Record<string, string>; questions: unknown } };
  ok("question: the answer names the pick, with the input back", r.updatedInput.answers["Which colour do you want?"] === "Green" && !!r.updatedInput.questions, r);
  const multi = { seq: 0, kind: "question", request_id: "m", input: { questions: [] }, questions: [{ question: "Which?", header: "", multiSelect: true, options: [{ label: "A" }, { label: "B" }] }] };
  const mr = questionResponse(multi, { "Which?": ["A", "B"] }) as { updatedInput: { answers: Record<string, string> } };
  ok("question: a multi-select's picks are joined", mr.updatedInput.answers["Which?"] === "A, B");
  const other = questionResponse(multi, { "Which?": ["  my own words "] }) as { updatedInput: { answers: Record<string, string> } };
  ok("question: Other's own words are the answer", other.updatedInput.answers["Which?"] === "my own words");
}

// ---- a hook's refusal, split for its card ----
{
  const h = hookParts("PreToolUse:Bash hook error: demo-guard: commands that name DENYME are refused.");
  ok("hook: the event and tool, then what it said", h.on === "PreToolUse:Bash" && h.message === "demo-guard: commands that name DENYME are refused.", h);
  ok("hook: a refusal's row names our guards, else the hook's event",
    refusedBy(hookParts("PreToolUse:Bash hook error: Blocked by bash-guard: git checkout -- (discards)")) === "bash-guard"
    && refusedBy(hookParts("PreToolUse:Edit hook error: deep-plan gate [coupons-ui]: not in increment 1")) === "deep-plan gate"
    && refusedBy(h) === "PreToolUse:Bash hook" && refusedBy(hookParts("blocked by policy")) === "a hook");
  ok("hook: a reason in another shape stays whole", hookParts("blocked by policy").message === "blocked by policy" && hookParts("blocked by policy").on === "");
}

// ---- the slash menu ----
{
  const c = play(golden("permission-turn"));
  const all = slashMatches(c, "/")!;
  ok("slash: a bare / lists commands", all.length === 12, all.length);
  const de = slashMatches(c, "/de")!;
  ok("slash: names starting with the text come first", de[0].name.startsWith("de") && de.some((s) => s.name === "design"), de.map((s) => s.name));
  ok("slash: an argument hint comes along", de.find((s) => s.name === "design")?.hint === "consent | revoke");
  // doctor, color and reload-plugins answer headless though Claude lists
  // them as terminal-only; send-to-project and fast don't.
  ok("slash: a command that answers headless is not sent to a terminal", slashMatches(c, "/doctor")!.find((s) => s.name === "doctor")?.terminal === false);
  ok("slash: a terminal-only command says so", slashMatches(c, "/send-to")!.find((s) => s.name === "send-to-project")?.terminal === true && needsTerminal(c, "fast") && needsTerminal(c, "focus"));
  // What sending a command does.
  ok("slash route: a terminal command swaps the pane", slashRoute(c, "/fast on").kind === "terminal" && slashRoute(c, "/fast on").args === "on");
  ok("slash route: /color with a name also colors the workspace", slashRoute(c, "/color red").kind === "color" && slashRoute(c, "/color red").args === "red" && slashRoute(c, "/color").kind === "send");
  ok("slash route: a bare picker goes to its pill", slashRoute(c, "/model").kind === "pill" && slashRoute(c, "/model sonnet").kind === "send" && slashRoute(c, "/effort").kind === "pill" && slashRoute(c, "/permissions").kind === "send");
  ok("slash route: plain text and other commands are sent", slashRoute(c, "hello /fast").kind === "send" && slashRoute(c, "/compact").kind === "send" && slashRoute(c, "/clear").kind === "send");
  ok("slash: past the name, or no slash, no menu", slashMatches(c, "/design consent") === null && slashMatches(c, "hello") === null);
  ok("slash: names containing the text follow", slashMatches(c, "/sync")!.some((s) => s.name === "design-sync"));
  // /btw is the chat's own: a side question for the Bosun, never Claude's.
  ok("slash: /btw is offered as the Bosun's, first", all[0].name === "btw" && all[0].description.includes("Bosun") && slashMatches(c, "/bt")![0].name === "btw" && all.filter((s) => s.name === "btw").length === 1);
  const btw = slashRoute(c, "/btw  who else edits relay.rs? ");
  ok("slash route: /btw asks the Bosun its question", btw.kind === "bosun" && btw.args === "who else edits relay.rs?", JSON.stringify(btw));
  ok("slash route: a bare /btw still goes to the Bosun's route (which asks for a question)", slashRoute(c, "/btw").kind === "bosun" && slashRoute(c, "/btw").args === "");
  ok("slash route: /btw only as the command", slashRoute(c, "/btwx hi").kind === "send" && slashRoute(c, "hi /btw x").kind === "send");
}

// ---- /btw asides in the feed ----
{
  const c = fresh();
  apply(c, { op: "hello", next_seq: 0, protocol: RELAY_PROTOCOL });
  let seq = 0;
  const ev = (kind: string, f: Record<string, unknown>) => apply(c, { op: "event", event: { seq: seq++, kind, ...f } });
  ev("sent", { text: "hi", sender: null });
  ev("turn_end", { status: "completed" });
  const idle = c.running;
  ev("aside", { id: "b1", question: "who else edits relay.rs?", state: "asking" });
  const asking = c.items.filter((i) => i.k === "aside");
  ok("aside: an ask places one entry, asking", asking.length === 1 && asking[0].k === "aside" && asking[0].state === "asking" && asking[0].question === "who else edits relay.rs?", JSON.stringify(asking));
  const ch = ev("aside", { id: "b1", question: "who else edits relay.rs?", state: "answered", answer: "dev/x (PR #9).", sources: [{ kind: "url", ref: "https://x/9", label: "PR #9" }, { kind: "file" }, "junk"] });
  const done = c.items.filter((i) => i.k === "aside");
  ok("aside: its answer updates the same entry, with the sources that have a ref", done.length === 1 && done[0].k === "aside" && done[0].state === "answered" && done[0].answer === "dev/x (PR #9)." && done[0].sources.length === 1 && done[0].sources[0].label === "PR #9" && ch.items.has("aside:b1"), JSON.stringify(done));
  ev("aside", { id: "b1", question: "who else edits relay.rs?", state: "asking" });
  const kept = c.items.find((i) => i.k === "aside");
  ok("aside: a late asking never takes the answer back", kept?.k === "aside" && kept.state === "answered" && kept.answer === "dev/x (PR #9).");
  ev("aside", { id: "b2", question: "q", state: "weird" });
  const odd = c.items.find((i) => i.k === "aside" && i.id === "b2");
  ok("aside: an unknown state reads as asking", odd?.k === "aside" && odd.state === "asking");
  ok("aside: an aside is not a turn of Claude's", c.running === idle && !idle && c.items.filter((i) => i.k === "user").length === 1);
  const k = localAside(c, { id: "b3", question: "q3", state: "asking", answer: "", sources: [], why: "" });
  localAside(c, { id: "b3", question: "q3", ...asideEnd({ state: "failed", why: "no answer after 30 minutes" }) });
  const mine = c.items.filter((i) => i.k === "aside" && i.id === "b3");
  ok("aside: one the page keeps is placed once and updated", k === "aside:b3" && mine.length === 1 && mine[0].k === "aside" && mine[0].local === true && mine[0].state === "failed" && mine[0].why.startsWith("no answer"), JSON.stringify(mine));
}
ok("modes: the pill's words", modeName("acceptEdits") === "Accept edits" && modeName("plan") === "Plan only" && !PILL_MODES.includes("bypassPermissions"));
// Auto is always offered, first: chats start there.
ok("modes: auto is always offered, first", pillModes("auto")[0] === "auto" && pillModes("default")[0] === "auto" && pillModes("default").length === PILL_MODES.length + 1 && modeName("auto").startsWith("Auto"));

// ---- Remote Control ----
{
  const c = fresh();
  apply(c, { op: "hello", next_seq: 0, protocol: RELAY_PROTOCOL });
  ok("remote: off before anything", c.remote.state === "off" && c.remote.url === "");
  let seq = 0;
  const ev = (e: Record<string, unknown>) => apply(c, { op: "event", event: { seq: seq++, ...e } } as never);
  ev({ kind: "remote", state: "connecting" });
  ok("remote: connecting", c.remote.state === "connecting");
  ev({ kind: "remote", state: "ready" });
  ok("remote: claude's ready counts as connecting", c.remote.state === "connecting");
  ev({ kind: "remote", state: "", url: "https://claude.ai/code/session_x" });
  ok("remote: an answer with only the link keeps the state", c.remote.state === "connecting" && c.remote.url === "https://claude.ai/code/session_x");
  ev({ kind: "remote", state: "connected" });
  ok("remote: connected keeps the link", c.remote.state === "connected" && c.remote.url === "https://claude.ai/code/session_x");
  ev({ kind: "remote", state: "off" });
  ok("remote: off drops the link", c.remote.state === "off" && c.remote.url === "");
  ev({ kind: "remote", state: "policy_disabled" });
  ok("remote: a policy refusal is a failure that says why", c.remote.state === "failed" && /policy/.test(c.remote.detail));
  // A page that attaches later reads it from the hello.
  const d = fresh();
  apply(d, { op: "hello", next_seq: 0, protocol: RELAY_PROTOCOL, remote: { state: "connected", url: "https://claude.ai/code/session_y" } });
  ok("remote: the hello carries it", d.remote.state === "connected" && d.remote.url === "https://claude.ai/code/session_y");
  ok("remote: an older relay is offered a restart", (() => { const o = fresh(); apply(o, { op: "hello", next_seq: 0, protocol: 2 }); return oldRelay(o); })());
}

// ---- asleep ----
{
  const c = fresh();
  const at = Date.UTC(2026, 11, 22, 14, 10); // a Tuesday
  apply(c, { op: "hello", next_seq: 4, protocol: RELAY_PROTOCOL, asleep: at });
  ok("asleep: the hello says since when", c.asleep === at && !c.running && !c.gone);
  apply(c, { op: "event", event: { seq: 4, kind: "sleep", asleep: false, at: at + 5 } } as never);
  ok("asleep: awake again, and nothing drawn in the feed", c.asleep === null && c.items.length === 0);
  apply(c, { op: "event", event: { seq: 5, kind: "sleep", asleep: true, at } } as never);
  ok("asleep: an event says so too", c.asleep === at);
  apply(c, { op: "relay_gone" });
  ok("asleep: a relay that is gone is not asleep", c.asleep === null);
  const older = fresh();
  apply(older, { op: "hello", next_seq: 0, protocol: RELAY_PROTOCOL });
  ok("asleep: an older relay never is", older.asleep === null);
  const w = (later: number) => sleepWords(at, at + later, "UTC");
  ok("asleep: today is a time", w(3_600_000) === "Asleep since 14:10 · send to wake", w(3_600_000));
  ok("asleep: this week is a weekday and time", w(86_400_000) === "Asleep since Tue 14:10 · send to wake", w(86_400_000));
  ok("asleep: longer ago is a date", w(9 * 86_400_000) === "Asleep since 22 Dec · send to wake", w(9 * 86_400_000));
}

// ---- /clear: a new session id mid-chat ----
{
  const c = fresh();
  apply(c, { op: "hello", next_seq: 0, protocol: RELAY_PROTOCOL });
  let seq = 0;
  const ev = (e: Record<string, unknown>) => apply(c, { op: "event", event: { seq: seq++, ...e } } as never);
  ev({ kind: "init", session_id: "s1", model: "m", permission_mode: "auto" });
  ev({ kind: "sent", id: "u1", text: "hi" });
  ev({ kind: "init", session_id: "s1", model: "m", permission_mode: "auto" });
  const before = c.items.filter((i) => i.k === "resumed").length;
  ev({ kind: "init", session_id: "s2", model: "m", permission_mode: "auto" });
  const seps = c.items.filter((i) => i.k === "resumed");
  ok("clear: the same session's init marks nothing", before === 0);
  ok("clear: a new session id marks a new session", seps.length === 1 && /New session/.test(String((seps[0] as { text?: string }).text)) && c.session === "s2", seps);
}
{
  const c = fresh("p");
  apply(c, { op: "event", event: { seq: 1, kind: "init", session_id: "s", model: "opus", permission_mode: "auto", cwd: "/w", slash_commands: [] } } as never);
  apply(c, { op: "event", event: { seq: 2, kind: "init", session_id: "s", model: "opus", permission_mode: "plan", cwd: "/w", slash_commands: [] } } as never);
  ok("modes: the first mode is kept when the mode changes", c.firstMode === "auto" && c.mode === "plan", c.firstMode);
}

// ---- small helpers ----
ok("sender: a name, a string, or you", senderName({ name: "dock" }) === "dock" && senderName("bosun") === "bosun" && senderName(null) === "you");
{
  const d = toolDiff("Edit", { old_string: "a\nb\nc", new_string: "a\nB\nc" })!;
  ok("diff: shared lines are context, the changed line del then add", JSON.stringify(d.lines) === JSON.stringify([{ t: "ctx", s: "a" }, { t: "del", s: "b" }, { t: "add", s: "B" }, { t: "ctx", s: "c" }]) && d.add === 1 && d.del === 1, d);
  const w = toolDiff("Write", { content: "x\ny\n" })!;
  ok("diff: a Write is all added", w.lines.every((l) => l.t === "add") && w.add === 3, w);
  const long = toolDiff("Write", { content: Array.from({ length: 100 }, (_, i) => `l${i}`).join("\n") }, 10)!;
  ok("diff: a long one is cut, with the rest counted", long.lines.length === 10 && long.more === 90);
  ok("diff: MultiEdit's edits in turn", toolDiff("MultiEdit", { edits: [{ old_string: "a", new_string: "b" }, { old_string: "c", new_string: "d" }] })!.lines.length === 4);
  ok("diff: a Read has none", toolDiff("Read", { file_path: "x" }) === null);
  const t: Tool = { k: "tool", key: "t", id: "t", name: "Edit", input: { old_string: "a", new_string: "b\nc" }, result: { text: "ok", error: false }, hook: null, task: null, children: [], ended: false };
  ok("state: an edit says what it changed", toolState(t).word === "+2 −1", toolState(t));
}
ok("clip: long output is cut with a count", clipOutput("1\n2\n3\n4\n", 2).text === "1\n2" && clipOutput("1\n2\n3\n4\n", 2).more === 2);
ok("summary: Grep names its pattern and path", toolSummary("Grep", { pattern: "foo", path: "src" }) === "foo  in src");
ok("end: a failed turn says why", endText("failed", "error_max_turns", "") === "The turn failed (error max turns).", endText("failed", "error_max_turns", ""));
// ---- the Compact offer, and files on a typed answer ----
{
  const M = 60_000, H = 60 * M;
  const c = (context: number, mods = {}) => ({ usage: { input: 0, output: 0, cost: 0, context, window: 1e6 }, running: false, gone: false, ...mods });
  const hour = { asked: 0, stale: H };
  const words = (at: number, chat = c(240_000), clock = hour) => compactOffer(chat, clock, at)?.words ?? null;
  ok("compact: nothing while the cache has long to live", words(49 * M) === null);
  ok("compact: offered in the last ten minutes", words(52 * M) === "cache cold in 8m", words(52 * M));
  ok("compact: still offered once cold", words(3 * H) === "cache cold");
  ok("compact: a small chat never offers", words(3 * H, c(199_999)) === null);
  ok("compact: not while a turn runs or the chat is gone", words(3 * H, c(240_000, { running: true })) === null && words(3 * H, c(240_000, { gone: true })) === null);
  ok("compact: a five-minute cache offers in its last half", words(2 * M, c(240_000), { asked: 0, stale: 5 * M }) === null && words(3 * M, c(240_000), { asked: 0, stale: 5 * M }) === "cache cold in 2m");
  ok("compact: no clock, no offer", compactOffer(c(240_000), null, 3 * H) === null);
  ok("answer files: words and a file", answerWithFiles(" like this ", ["/t/a b.png"]) === "like this [attached file: /t/a b.png]");
  ok("answer files: files alone", answerWithFiles(" ", ["/t/a", "/t/b"]) === "[attached files: /t/a; /t/b]");
  ok("answer files: words alone", answerWithFiles(" hi ", []) === "hi");
}

// ---- ↑ brings back sent prompts, and a queued message comes back to edit ----
{
  const user = (text: string, sender = "you"): Item => ({ k: "user", key: text, id: text, text, sender });
  const ps = ownPrompts([user("one"), user("two"), user("two"), user("from Sam", "Sam"), user("  "), user("three\nlines")]);
  ok("recall: own prompts only, a repeat once", JSON.stringify(ps) === JSON.stringify(["one", "two", "three\nlines"]), ps);
  const key = (k: string, mods = {}) => ({ key: k, shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, isComposing: false, ...mods });
  const box = (value: string, at = value.length) => ({ value, start: at, end: at });
  const a = recallStep(key("ArrowUp"), box(""), ps, null);
  ok("recall: ↑ in an empty box is the newest", a?.value === "three\nlines", a);
  const b = recallStep(key("ArrowUp"), box(a!.value), ps, a!.now);
  ok("recall: ↑ again is the one before", b?.value === "two", b);
  const first = recallStep(key("ArrowUp"), box("one"), ps, { at: 0, text: "one" });
  ok("recall: ↑ on the oldest stays", first?.value === "one" && first.now?.at === 0, first);
  ok("recall: ↓ goes forward", recallStep(key("ArrowDown"), box("two"), ps, b!.now)?.value === "three\nlines");
  const out = recallStep(key("ArrowDown"), box(a!.value), ps, a!.now);
  ok("recall: ↓ past the newest empties the box", out?.value === "" && out.now === null, out);
  ok("recall: an edited prompt keeps its arrows", recallStep(key("ArrowUp"), box("two!"), ps, b!.now) === null);
  ok("recall: a moved caret keeps its arrows", recallStep(key("ArrowUp"), box("two", 1), ps, b!.now) === null);
  ok("recall: a draft keeps its arrows", recallStep(key("ArrowUp"), box("draft"), ps, null) === null);
  ok("recall: ↓ in an empty box is nothing", recallStep(key("ArrowDown"), box(""), ps, null) === null);
  ok("recall: ⌥↑ jumps between prompts, not this", recallStep(key("ArrowUp", { altKey: true }), box(""), ps, null) === null);
  ok("recall: no prompts leaves the box empty", (recallStep(key("ArrowUp"), box(""), [], null)?.value ?? "") === "");
  ok("edit queued: into an empty box", editBack("queued", " ") === "queued");
  ok("edit queued: before a draft", editBack("queued", "draft") === "queued\n\ndraft");
  const q = { id: "q1", text: "hi", held: false };
  ok("edit queued: own text only", canEditQueued(q) && !canEditQueued({ ...q, sender: { name: "Sam" } }) && !canEditQueued({ ...q, images: [{} as never] }));
}

{
  const k = (key: string, mods: Partial<{ shiftKey: boolean; metaKey: boolean; ctrlKey: boolean; altKey: boolean; isComposing: boolean }> = {}, text = "hi") =>
    composerKey({ key, shiftKey: false, metaKey: false, ctrlKey: false, altKey: false, isComposing: false, ...mods }, text);
  ok("keys: Enter sends", k("Enter") === "send");
  ok("keys: Shift+Enter is a new line", k("Enter", { shiftKey: true }) === "newline");
  ok("keys: Enter on an empty box does nothing", k("Enter", {}, "  ") === null);
  ok("keys: Enter while an IME composes does nothing", k("Enter", { isComposing: true }) === null);
  ok("keys: Escape gives the keys back to the Dock", k("Escape") === "blur");
  ok("keys: ⌘ and a digit are the Dock's", k("1", { metaKey: true }) === null && k("Enter", { metaKey: true }) === null);
}

// ---- the relay's protocol, and when a restart or hand-over loses nothing ----
{
  const rs = fs.readFileSync(path.join(HERE, "..", "crates", "crew-core", "src", "chat", "relay.rs"), "utf8");
  const m = /pub const PROTOCOL: u32 = (\d+);/.exec(rs);
  ok("protocol: the page speaks the relay's own version", m !== null && Number(m[1]) === RELAY_PROTOCOL, m?.[1]);
  const c = fresh();
  apply(c, { op: "hello", next_seq: 0, protocol: RELAY_PROTOCOL });
  ok("protocol: a current relay is not old", c.protocol === RELAY_PROTOCOL && !oldRelay(c));
  const o = fresh();
  apply(o, { op: "hello", next_seq: 0, protocol: RELAY_PROTOCOL - 1 || 0 });
  if (RELAY_PROTOCOL > 1) ok("protocol: an older relay is offered a restart", oldRelay(o));
  const old = fresh();
  old.protocol = RELAY_PROTOCOL - 0.5;
  ok("protocol: anything below the page's is old", oldRelay(old));
  old.gone = true;
  ok("protocol: a gone relay is resumed, not restarted", !oldRelay(old));
  const none = fresh();
  apply(none, { op: "hello", next_seq: 0 });
  ok("protocol: a hello without one is not called old", none.protocol === 0 && !oldRelay(none));
  const s = fresh();
  ok("settled: idle with no card", settled(s));
  s.running = true;
  ok("settled: not mid-turn", !settled(s));
  s.running = false;
  s.pending.set("r1", { seq: 1, kind: "permission" } as Ev);
  ok("settled: not while a card waits", !settled(s));
}

{
  // Every plugin hooked on one event reports on its own: one chip per
  // event, with a count; a failure stands apart.
  const ch = (id: string, name: string, event: string, outcome = "success") => ({ id, name, event, outcome });
  const g = hookGroups([
    ch("a", "PreToolUse:Bash", "PreToolUse"), ch("b", "PreToolUse:Bash", "PreToolUse"), ch("c", "PreToolUse:Bash", "PreToolUse"),
    ch("d", "Stop", "Stop"), ch("e", "Stop", "Stop", "error"), ch("f", "Stop", "Stop"), ch("g", "Stop", "Stop", ""),
  ]);
  ok("hooks: three PreToolUse hooks are one chip of 3", g.some((x) => x.label === "PreToolUse:Bash" && x.n === 3 && !x.bad), g);
  ok("hooks: ok and running Stop hooks are one chip of 3", g.some((x) => x.label === "Stop" && x.n === 3 && !x.bad), g);
  ok("hooks: the failed Stop hook is its own chip", g.some((x) => x.label === "Stop" && x.n === 1 && x.bad), g);
  ok("hooks: three chips in all", g.length === 3, g);
  ok("hooks: the skipped label is left out", hookGroups([ch("a", "PreToolUse:Bash", "PreToolUse")], "PreToolUse:Bash").length === 0);
  // The hooks row after a refused call does not repeat the card's hook,
  // even when the refusal lands after the row.
  const c = fresh();
  apply(c, { op: "event", event: { seq: 1, kind: "tool_call", id: "t1", name: "Bash", input: { command: "echo DENYME" } } as Ev });
  apply(c, { op: "event", event: { seq: 2, kind: "hook", hook_id: "h1", name: "PreToolUse:Bash", event: "PreToolUse", outcome: "success" } as Ev });
  const row = c.items[c.items.length - 1];
  ok("hooks: before the refusal nothing is skipped", row.k === "hooks" && refusedHook(c, row) === "");
  const ch2 = apply(c, { op: "event", event: { seq: 3, kind: "hook_outcome", tool_use_id: "t1", decision: "block", reason: "PreToolUse:Bash hook error: demo-guard: no." } as Ev });
  ok("hooks: the refusal redraws the row after the card", ch2.items.has(row.key), [...ch2.items]);
  ok("hooks: the card's hook is skipped in that row", refusedHook(c, row) === "PreToolUse:Bash");
}

{
  // An answered card says what the answer was, from the relay's record.
  const perm = { seq: 1, kind: "permission", tool: "Bash", input: { command: "ls" },
    suggestions: [{ type: "addRules", rules: [{ toolName: "Bash", ruleContent: "ls" }], destination: "session" }] } as Ev;
  ok("answer: allowed once", answerWords(perm, { behavior: "allow" }) === "Allowed");
  const keep = permissionChoices(perm)[1];
  ok("answer: a kept rule names its choice", answerWords(perm, { behavior: "allow", updatedPermissions: (keep.response as { updatedPermissions: unknown[] }).updatedPermissions }) === keep.label, keep.label);
  ok("answer: a denial with its reason", answerWords(perm, { behavior: "deny", message: "not now" }) === "Denied, “not now”");
  ok("answer: a denial with the default reason", answerWords(perm, { behavior: "deny", message: "The person denied this." }) === "Denied");
  ok("answer: no record, no words", answerWords(perm, undefined) === "");
  const q = { seq: 2, kind: "question", questions: [{ question: "Colour?", options: [{ label: "Red" }, { label: "Green" }] }] } as Ev;
  ok("answer: a question's picks", answerWords(q, { behavior: "allow", answers: { "Colour?": "Green" } }) === "Green");
  ok("answer: picks by question, a multi-select split", JSON.stringify(answerPicks(q, { answers: { "Colour?": "Red, Green" } })) === JSON.stringify({ "Colour?": ["Red", "Green"] }));
  const commas = { seq: 4, kind: "question", questions: [{ question: "Keep?", multiSelect: true, options: [{ label: "Yes, keep both" }, { label: "No" }, { label: "Yes" }] }] } as Ev;
  ok("answer: a label with a comma is one pick", JSON.stringify(answerPicks(commas, { answers: { "Keep?": "Yes, keep both" } })) === JSON.stringify({ "Keep?": ["Yes, keep both"] }), answerPicks(commas, { answers: { "Keep?": "Yes, keep both" } }));
  ok("answer: two picks, one with a comma", JSON.stringify(answerPicks(commas, { answers: { "Keep?": "Yes, keep both, No" } })) === JSON.stringify({ "Keep?": ["Yes, keep both", "No"] }));
  // The relay's answered event keeps it on the card, for a later draw.
  const c = fresh();
  apply(c, { op: "event", event: { ...perm, request_id: "r9" } as Ev });
  apply(c, { op: "event", event: { seq: 3, kind: "answered", request_id: "r9", by: "dock", answer: { behavior: "deny", message: "no" } } as Ev });
  const card = c.items.find((x) => x.k === "card");
  ok("answer: the answered card keeps the record", card?.k === "card" && card.state === "answered" && card.answer?.message === "no");
  // The model pill names a model, not its id.
  ok("model: an id is named", modelName("claude-haiku-5-5") === "Haiku 5.5", modelName("claude-haiku-5-5"));
  ok("model: the 5.6 ids the aliases resolve to", modelName("claude-opus-5-6") === "Opus 5.6" && modelName("claude-sonnet-5-6[1m]") === "Sonnet 5.6 (1M)");
  ok("model: an alias is named", modelName("opus") === "Opus");
  ok("model: a dated id with 1M", modelName("claude-sonnet-4-5-20250929[1m]") === "Sonnet 4.5 (1M)", modelName("claude-sonnet-4-5-20250929[1m]"));
  ok("model: another shape stays", modelName("gpt-x/y") === "gpt-x/y");
}

// ---- turns: grouping items by turn and summarizing folded activity ----
{
  // A busy turn: prompt, tools + hooks + thinking folded into one activity
  // group, reply text, and checkpoint diff card at the end.
  const c = fresh();
  const ev = (seq: number, kind: string, x: Record<string, unknown> = {}) => apply(c, { op: "event", event: { seq, kind, ...x } });
  ev(0, "sent", { id: "u1", text: "Fix coupons" });
  ev(1, "checkpoint", { turn: "t1", sent_id: "u1", phase: "before", commit: "aaa" });
  ev(2, "thinking", { message_id: "m1", index: 0, text: "Check the route." });
  ev(3, "tool_call", { id: "r1", name: "Read", input: { file_path: "a.ts" }, message_id: "m1" });
  ev(4, "tool_result", { tool_use_id: "r1", content: "ok" });
  ev(5, "tool_call", { id: "r2", name: "Read", input: { file_path: "b.ts" }, message_id: "m1" });
  ev(6, "tool_result", { tool_use_id: "r2", content: "ok" });
  ev(7, "tool_call", { id: "r3", name: "Read", input: { file_path: "c.ts" }, message_id: "m1" });
  ev(8, "tool_result", { tool_use_id: "r3", content: "ok" });
  ev(9, "tool_call", { id: "e1", name: "Edit", input: { file_path: "a.ts", old_string: "x", new_string: "y" }, message_id: "m1" });
  ev(10, "tool_result", { tool_use_id: "e1", content: "ok" });
  ev(11, "tool_call", { id: "b1", name: "Bash", input: { command: "npm test" }, message_id: "m1" });
  ev(12, "hook", { phase: "started", hook_id: "h1", name: "PreToolUse:Bash", event: "PreToolUse" });
  ev(13, "hook", { phase: "response", hook_id: "h1", name: "PreToolUse:Bash", event: "PreToolUse", outcome: "success" });
  ev(14, "tool_result", { tool_use_id: "b1", content: "PASS" });
  ev(15, "text", { message_id: "m2", index: 0, text: "Fixed the coupon route." });
  ev(16, "hook", { phase: "started", hook_id: "h2", name: "Stop", event: "Stop" });
  ev(17, "hook", { phase: "response", hook_id: "h2", name: "Stop", event: "Stop", outcome: "success" });
  ev(18, "turn_end", { status: "completed", reason: "completed", duration_ms: 1000, num_turns: 2 });
  ev(19, "checkpoint", { turn: "t1", sent_id: "u1", phase: "after", commit: "bbb" });

  const units = groupTurns(c.items, { breaks: c.turnBreaks });
  ok("turns: one turn unit holds prompt, activity, reply and checkpoint", units.length === 1 && units[0].k === "turn", units.length);
  const t = units[0] as Turn;
  ok("turns: user bubble opens the turn", t.user?.text === "Fix coupons");
  ok("turns: body keeps reply then checkpoint outside the fold", t.body.map((x) => x.k).join() === "text,ext", t.body.map((x) => x.k));
  ok("turns: activity lands before reply", t.activityAt === 0);
  const s = activitySummary(t.activity, { skippedHook: (row) => refusedHook(c, row) });
  ok("turns: activity summary counts steps, groups repeated tools and reports ok hooks",
    s.visible && !s.bad && !s.running && s.head === "6 steps" && s.detail === "Read ×3, Edit, Bash, thinking" && s.okNote === "hooks ok", s);
}

{
  // Failures never go quiet: failed tool, failed hook, stopped tool, refused tool.
  const c = fresh();
  const ev = (seq: number, kind: string, x: Record<string, unknown> = {}) => apply(c, { op: "event", event: { seq, kind, ...x } });
  ev(0, "sent", { id: "u1", text: "run tests" });
  ev(1, "tool_call", { id: "t1", name: "Bash", input: { command: "npm test" }, message_id: "m1" });
  ev(2, "tool_result", { tool_use_id: "t1", content: "FAIL", is_error: true });
  ev(3, "hook", { phase: "response", hook_id: "h1", name: "Stop", event: "Stop", outcome: "error" });
  ev(4, "tool_call", { id: "t2", name: "Read", input: { file_path: "x.ts" }, message_id: "m1" });
  ev(5, "turn_end", { status: "interrupted", reason: "", duration_ms: 100, num_turns: 1 });
  const t = groupTurns(c.items, { breaks: c.turnBreaks })[0] as Turn;
  const s = activitySummary(t.activity, { skippedHook: (row) => refusedHook(c, row) });
  ok("turns: failed tool, failed hook (named phase) and stopped tool surface on folded row",
    s.bad && s.problem === "1 step failed · Stop hook failed · 1 stopped" && s.okNote === "", s);
  ok("turns: end line stays outside the fold", t.body.some((x) => x.k === "end"));
  // Refused tool stays outside the fold; activitySummary also flags one if passed directly.
  const refTool: Tool = { k: "tool", key: "tool:ref", id: "ref", name: "Bash", input: { command: "rm -rf" }, result: null, hook: { decision: "deny", reason: "PreToolUse:Bash hook error: blocked", raw: "{}" }, task: null, children: [], ended: false };
  ok("turns: refused tool is not folded into activity", isRefusedTool(refTool) && !isActivityItem(refTool));
  const rs = activitySummary([refTool]);
  ok("turns: activitySummary surfaces refused tool", rs.bad && rs.problem === "1 refused", rs);
}

{
  // Cards, hook-deny, and outCard / keepOut workflow/visual tools stay outside the fold.
  const c = play(golden("permission-turn"));
  const units = groupTurns(c.items, { breaks: c.turnBreaks });
  const t = units[0] as Turn;
  ok("turns: waiting permission card stays outside the fold", t.body.some((x) => x.k === "card") && t.activity.some((x) => x.k === "tool"));
  const singleSum = activitySummary(t.activity);
  ok("turns: single tool step shows its command preview", singleSum.singleArg === "touch chat-fixture.txt", singleSum);
  // Once allowed, the settled permission card folds into the turn's activity; a denied one stays outside.
  const reqId = (t.body.find((x) => x.k === "card") as Extract<Item, { k: "card" }>).request_id;
  apply(c, { op: "event", event: { seq: 200, kind: "answered", request_id: reqId, by: "dock", answer: { behavior: "allow" } } });
  const afterAllow = groupTurns(c.items, { breaks: c.turnBreaks })[0] as Turn;
  ok("turns: settled allowed permission folds into activity", !afterAllow.body.some((x) => x.k === "card") && afterAllow.activity.some((x) => x.k === "card"));
  const denyC = play(golden("permission-turn"));
  const denyId = (denyC.items.find((x) => x.k === "card") as Extract<Item, { k: "card" }>).request_id;
  apply(denyC, { op: "event", event: { seq: 200, kind: "answered", request_id: denyId, by: "dock", answer: { behavior: "deny", message: "no" } } });
  const afterDeny = groupTurns(denyC.items, { breaks: denyC.turnBreaks })[0] as Turn;
  ok("turns: denied permission stays outside the fold", afterDeny.body.some((x) => x.k === "card"));

  const hc = play(golden("hook-deny"));
  const ht = groupTurns(hc.items, { breaks: hc.turnBreaks })[0] as Turn;
  ok("turns: hook-deny card stays outside the fold", ht.body.some((x) => x.k === "tool" && isRefusedTool(x)));
  const hs = activitySummary(ht.activity, { skippedHook: (row) => refusedHook(hc, row) });
  ok("turns: passing Stop hook alone needs no standalone footer bar", !hs.visible && !hs.bad && hs.hooks === 1, hs);
  {
    // A subagent's hooks start and finish all through a turn; the bar must not
    // blink in while one runs and out when it ends.
    const sub = fresh();
    apply(sub, { op: "event", event: { seq: 0, kind: "sent", id: "m1", text: "go" } });
    apply(sub, { op: "event", event: { seq: 1, kind: "text", text: "Reviewing.", message_id: "a1" } });
    apply(sub, { op: "event", event: { seq: 2, kind: "hook", hook_id: "h1", name: "PreToolUse:Bash", event: "PreToolUse" } });
    const runSum = activitySummary((groupTurns(sub.items, { breaks: sub.turnBreaks })[0] as Turn).activity, { turnRunning: true });
    apply(sub, { op: "event", event: { seq: 3, kind: "hook", hook_id: "h1", name: "PreToolUse:Bash", event: "PreToolUse", outcome: "success" } });
    const doneSum = activitySummary((groupTurns(sub.items, { breaks: sub.turnBreaks })[0] as Turn).activity, { turnRunning: true });
    ok("turns: a running passing hook alone draws no bar either, so it cannot blink", !runSum.visible && !doneSum.visible, [runSum, doneSum]);
  }

  // keepOut keeps visual tools completely outside; outCard folds the tool and promotes its workflow card.
  const wf = fresh();
  apply(wf, { op: "event", event: { seq: 0, kind: "tool_call", id: "vis1", name: "mcp__regatta_visual__show", input: { html: "<p>hi</p>" }, message_id: "m1" } });
  apply(wf, { op: "event", event: { seq: 1, kind: "tool_call", id: "chk1", name: "Bash", input: { command: "deep-plan check run p 1" }, message_id: "m1" } });
  apply(wf, { op: "event", event: { seq: 2, kind: "tool_result", tool_use_id: "chk1", content: "ok" } });
  const wt = groupTurns(wf.items, {
    keepOut: (it) => it.k === "tool" && it.name === "mcp__regatta_visual__show",
    outCard: (it) => it.k === "tool" && it.id === "chk1",
  })[0] as Turn;
  ok("turns: keepOut stays top-level; outCard folds tool and promotes card slot",
    wt.body.length === 2 && wt.body[0].k === "tool" && wt.body[1].k === "out" && wt.activity.length === 1, wt.body.map((x) => x.k));
  const wsum = activitySummary(wt.activity, { body: wt.body, outCardVisible: () => true });
  ok("turns: single visible out-promoted workflow card suppresses redundant 1-step bar", !wsum.visible, wsum);
  const wsumHidden = activitySummary(wt.activity, { body: wt.body, outCardVisible: () => false });
  ok("turns: hidden workflow card keeps its single-step activity bar visible", wsumHidden.visible, wsumHidden);
}

{
  // Live progress while running, waiting status on permission card, and running subagent staying outside the fold.
  const evs = golden("subagent");
  const c = fresh();
  for (const e of evs) if (e.seq <= 12) apply(c, { op: "event", event: e });
  const agent = tools(c).find((x) => x.name === "Agent")!;
  ok("turns: running subagent stays outside the fold", isRunningTask(agent) && !isActivityItem(agent));
  const mid = groupTurns(c.items, { breaks: c.turnBreaks });
  ok("turns: running subagent sits in turn body", (mid[0] as Turn).body.some((x) => x.key === agent.key));
  for (const e of evs) apply(c, { op: "event", event: e });
  const done = groupTurns(c.items, { breaks: c.turnBreaks });
  ok("turns: completed subagent folds into activity, follow-up reply is its own turn",
    done.length === 2 && (done[0] as Turn).activity.some((x) => x.key === agent.key) && (done[1] as Turn).body.length === 1, done.map((u) => (u.k === "turn" ? [u.activity.length, u.body.length] : u.k)));
  const doneSum = activitySummary((done[0] as Turn).activity);
  ok("turns: finished empty thinking is dropped alongside real tool steps",
    doneSum.steps === 1 && doneSum.head === "1 step" && doneSum.detail === "Agent" && doneSum.singleArg === "Run echo from-sub", doneSum);

  // Live tool call shows current step without opening the fold, and "waiting" when blocked on a card.
  const live = fresh();
  apply(live, { op: "event", event: { seq: 0, kind: "sent", id: "m1", text: "check" } });
  apply(live, { op: "event", event: { seq: 1, kind: "tool_call", id: "b1", name: "Bash", input: { command: "npm test -- coupons" }, message_id: "m" } });
  const lt = groupTurns(live.items, { breaks: live.turnBreaks })[0] as Turn;
  const ls = activitySummary(lt.activity, { turnRunning: live.running });
  ok("turns: live tool shows running command on folded row", ls.running && !ls.waiting && ls.statusWord === "running" && ls.live?.label === "Bash" && ls.live.arg === "npm test -- coupons", ls);
  const ws = activitySummary(lt.activity, { turnRunning: live.running, waitingCard: true });
  ok("turns: waiting card switches live status word to waiting", ws.running && ws.waiting && ws.statusWord === "waiting", ws);

  // Zero-arg running tool uses "running" as statusWord, not the lowercased tool name.
  const zeroArg = fresh();
  apply(zeroArg, { op: "event", event: { seq: 0, kind: "tool_call", id: "z1", name: "EnterPlanMode", input: {}, message_id: "m" } });
  const zs = activitySummary((groupTurns(zeroArg.items)[0] as Turn).activity);
  ok("turns: zero-arg running tool reports running statusWord", zs.running && zs.statusWord === "running", zs);

  // AskUserQuestion displays as plain "Question", and hides redundant 1-step bar when its Question card is present.
  const q = play(golden("ask-question"));
  const qt = groupTurns(q.items)[0] as Turn;
  const qs = activitySummary(qt.activity);
  ok("turns: AskUserQuestion displays as Question", qs.detail === "Question", qs);
  const qWithBody = activitySummary(qt.activity, { body: qt.body });
  ok("turns: single AskUserQuestion with Question card suppresses redundant 1-step bar", !qWithBody.visible, qWithBody);

  // Thinking-only turn exposes the actual active thinking item even after a skipped hook or dropped empty thinking block.
  const th = fresh();
  apply(th, { op: "event", event: { seq: 0, kind: "sent", id: "m1", text: "explain" } });
  apply(th, { op: "event", event: { seq: 1, kind: "thinking", message_id: "m", index: 0, text: "" } });
  apply(th, { op: "event", event: { seq: 2, kind: "thinking_delta", message_id: "m", index: 1, text: "Checking..." } });
  const ts = activitySummary((groupTurns(th.items)[0] as Turn).activity);
  ok("turns: onlyThinking picks active thinking item over dropped empty block",
    ts.onlyThinking && ts.head === "Thinking…" && ts.onlyThinkingItem?.text === "Checking...", ts);

  const refTh = fresh();
  apply(refTh, { op: "event", event: { seq: 0, kind: "tool_call", id: "b1", name: "Bash", input: { command: "echo DENYME" }, message_id: "m" } });
  apply(refTh, { op: "event", event: { seq: 1, kind: "hook", phase: "response", hook_id: "h1", name: "PreToolUse:Bash", event: "PreToolUse", outcome: "success" } });
  apply(refTh, { op: "event", event: { seq: 2, kind: "hook_outcome", tool_use_id: "b1", decision: "deny", reason: "PreToolUse:Bash hook error: blocked" } });
  apply(refTh, { op: "event", event: { seq: 3, kind: "thinking", message_id: "m2", index: 0, text: "Adjusting approach." } });
  const rts = activitySummary((groupTurns(refTh.items)[0] as Turn).activity, { skippedHook: (row) => refusedHook(refTh, row) });
  ok("turns: onlyThinking picks thinking item even when a skipped hooks row precedes it",
    rts.onlyThinking && rts.head === "Thinking" && rts.onlyThinkingItem?.text === "Adjusting approach.", rts);

  // Feed separators (resumed, gap, compact) sit between turn units.
  const sep = fresh();
  apply(sep, { op: "hello", next_seq: 0 });
  apply(sep, { op: "event", event: { seq: 0, kind: "sent", id: "m1", text: "hi" } });
  apply(sep, { op: "event", event: { seq: 1, kind: "compact", trigger: "manual", pre_tokens: 1000, post_tokens: 200 } });
  apply(sep, { op: "event", event: { seq: 2, kind: "sent", id: "m2", text: "next" } });
  const su = groupTurns(sep.items, { breaks: sep.turnBreaks });
  ok("turns: compact separator splits turns cleanly", su.map((u) => u.k).join() === "turn,compact,turn", su.map((u) => u.k));
}

// ---- pinned waiting card: oldest pinned, count, queue order and hand-off ----
{
  const c = fresh();
  ok("pin: nothing waits in a fresh chat", pinnedWaiting(c) === null && waitingPosition(c, "r1") === null);
  apply(c, { op: "event", event: { seq: 1, kind: "permission", request_id: "r1", tool: "Bash", input: { command: "ls" } } as Ev });
  const p1 = pinnedWaiting(c);
  ok("pin: single waiting card is pinned with count 1", p1?.id === "r1" && p1.count === 1, p1);
  ok("pin: single card is at position 0 of 1", JSON.stringify(waitingPosition(c, "r1")) === JSON.stringify({ index: 0, total: 1 }));
  apply(c, { op: "event", event: { seq: 2, kind: "question", request_id: "r2", questions: [{ question: "Keep?", options: [{ label: "Yes" }] }], input: {} } as Ev });
  const p2 = pinnedWaiting(c);
  ok("pin: two waiting cards keep oldest pinned with count 2", p2?.id === "r1" && p2.count === 2, p2);
  ok("pin: positions reflect queue order", waitingPosition(c, "r1")?.index === 0 && waitingPosition(c, "r2")?.index === 1 && waitingPosition(c, "r2")?.total === 2);
  // Answering the oldest promotes the second and marks the second's feed placeholder dirty.
  const ch = apply(c, { op: "event", event: { seq: 3, kind: "answered", request_id: "r1", by: "dock", answer: { behavior: "allow" } } as Ev });
  ok("pin: answering oldest touches both cards so the next placeholder updates", ch.items.has("card:r1") && ch.items.has("card:r2") && ch.state, [...ch.items]);
  const p3 = pinnedWaiting(c);
  ok("pin: second card becomes pinned with count 1", p3?.id === "r2" && p3.count === 1 && waitingPosition(c, "r2")?.index === 0, p3);
  ok("pin: answered card is no longer waiting", waitingPosition(c, "r1") === null);
  // Relay gone clears the pin.
  apply(c, { op: "relay_gone" });
  ok("pin: relay_gone clears pinned card", pinnedWaiting(c) === null && waitingPosition(c, "r2") === null);
  // Multi-question progress counts questions with a non-blank pick.
  const mq = { seq: 1, kind: "question", questions: [{ question: "Q1?", options: [{ label: "A" }] }, { question: "Q2?", options: [{ label: "B" }] }, { question: "Q3?", options: [{ label: "C" }] }] } as Ev;
  ok("pin: answeredCount starts at 0 of 3", JSON.stringify(answeredCount(mq, {})) === JSON.stringify({ done: 0, total: 3 }));
  ok("pin: answeredCount ignores blank picks and counts filled", JSON.stringify(answeredCount(mq, { "Q1?": ["A"], "Q2?": ["  "], "Q3?": ["C"] })) === JSON.stringify({ done: 2, total: 3 }));
}

// ---- in-place patching: textEdit, keyedDiff, toolShape, cardShape ----
{
  const applyEdit = (s: string, ed: ReturnType<typeof textEdit>) =>
    ed ? s.slice(0, ed.at) + ed.add + s.slice(ed.at + ed.drop) : s;
  ok("textEdit: equal strings need no edit", textEdit("abc", "abc") === null);
  const app = textEdit("line 1\nline 2", "line 1\nline 2\nline 3");
  ok("textEdit: append touches only the tail", app?.at === 13 && app.drop === 0 && app.add === "\nline 3", app);
  const tail = textEdit("line 1\nstatus: 1", "line 1\nstatus: 2");
  ok("textEdit: tail edit preserves prefix", tail?.at === 15 && tail.drop === 1 && tail.add === "2", tail);
  const mid = textEdit("alpha beta gamma", "alpha BETA gamma");
  ok("textEdit: middle edit keeps prefix and suffix", mid?.at === 6 && mid.drop === 4 && mid.add === "BETA", mid);
  const del = textEdit("hello world", "hello");
  ok("textEdit: deletion drops suffix cleanly", del?.at === 5 && del.drop === 6 && del.add === "", del);
  // Two astral chars sharing the same high surrogate (0xD83D) must never split.
  const sur = textEdit("\u{1F600}a", "\u{1F601}a");
  ok("textEdit: surrogate pair is never split at prefix", sur?.at === 0 && sur.drop === 2 && sur.add === "\u{1F601}", sur);
  const surTail = textEdit("x\u{1F600}", "y\u{1F600}");
  ok("textEdit: surrogate pair is never split at suffix", applyEdit("x\u{1F600}", surTail) === "y\u{1F600}", surTail);
  // Every pair round-trips back to `next`.
  const samples = ["", "a", "abc", "abXcd", "abYc", "line 1\nline 2", "line 1\nline 2\nline 3", "\u{1F600}\u{1F601}"];
  let roundTrip = true;
  for (const a of samples) {
    for (const b of samples) {
      if (applyEdit(a, textEdit(a, b)) !== b) roundTrip = false;
    }
  }
  ok("textEdit: every pair round-trips", roundTrip);

  const kdSame = keyedDiff(["a", "b"], ["a", "b"]);
  ok("keyedDiff: same keys are a prefix with no drop or add", kdSame.prefix && kdSame.drop.length === 0 && kdSame.add.length === 0, kdSame);
  const kdApp = keyedDiff(["a", "b"], ["a", "b", "c", "d"]);
  ok("keyedDiff: append-only is a prefix", kdApp.prefix && kdApp.drop.length === 0 && kdApp.add.join() === "c,d", kdApp);
  const kdEmpty = keyedDiff([], ["a"]);
  ok("keyedDiff: empty to non-empty is a prefix", kdEmpty.prefix && kdEmpty.add.join() === "a", kdEmpty);
  const kdDrop = keyedDiff(["a", "b", "c"], ["a", "c"]);
  ok("keyedDiff: removal names dropped key and is not a prefix", !kdDrop.prefix && kdDrop.drop.join() === "b" && kdDrop.add.length === 0, kdDrop);
  const kdReord = keyedDiff(["a", "b"], ["b", "a"]);
  ok("keyedDiff: reorder is not a prefix", !kdReord.prefix && kdReord.drop.length === 0 && kdReord.add.length === 0, kdReord);
  const kdMid = keyedDiff(["a", "c"], ["a", "b", "c"]);
  ok("keyedDiff: middle insert is not a prefix", !kdMid.prefix && kdMid.add.join() === "b", kdMid);

  const baseTool: Tool = { k: "tool", key: "tool:1", id: "1", name: "Bash", input: { command: "ls" }, result: null, hook: null, task: null, children: [], ended: false };
  ok("toolShape: normal tool is fold", toolShape(baseTool, false) === "fold");
  ok("toolShape: custom ext card is ext", toolShape(baseTool, true) === "ext");
  ok("toolShape: allowed hook stays fold", toolShape({ ...baseTool, hook: { decision: "allow", reason: "", raw: "" } }, false) === "fold");
  ok("toolShape: refused hook is deny even with ext card", toolShape({ ...baseTool, hook: { decision: "deny", reason: "no", raw: "" } }, true) === "deny");

  const permItem: Extract<Item, { k: "card" }> = { k: "card", key: "card:p1", request_id: "p1", ev: { seq: 1, kind: "permission" }, state: "waiting", by: "" };
  const qItem: Extract<Item, { k: "card" }> = { k: "card", key: "card:q1", request_id: "q1", ev: { seq: 2, kind: "question" }, state: "waiting", by: "" };
  ok("cardShape: waiting permission is permission-live", cardShape(permItem, false) === "permission-live");
  ok("cardShape: waiting permission when gone is permission-settled", cardShape(permItem, true) === "permission-settled");
  ok("cardShape: answered permission is permission-settled", cardShape({ ...permItem, state: "answered" }, false) === "permission-settled");
  ok("cardShape: waiting question is question-live", cardShape(qItem, false) === "question-live");
  ok("cardShape: waiting question when gone is question-settled", cardShape(qItem, true) === "question-settled");
  ok("cardShape: withdrawn question is question-settled", cardShape({ ...qItem, state: "withdrawn" }, false) === "question-settled");
}

// ---- scroll-follow state machine: no 48px tug-of-war while streaming ----
{
  const s = (over: Partial<Parameters<typeof nextPinned>[0]> = {}) =>
    nextPinned({ pinned: true, prevTop: 1000, top: 1000, client: 600, height: 1600, ...over });
  ok("scroll: fits in viewport stays pinned", s({ pinned: false, prevTop: 0, top: 0, client: 600, height: 400 }) === true);
  // Gentle 3px upward scroll immediately unpins (previously stayed pinned within 48px).
  ok("scroll: small 3px upward scroll unpins immediately", s({ pinned: true, prevTop: 1000, top: 997 }) === false);
  // Cumulative <= 1px upward steps still unpin once gap > 2.
  ok("scroll: 1px upward step past 2px gap unpins", s({ pinned: true, prevTop: 998, top: 997 }) === false);
  // Queued scroll event from stickToEnd at gap 0 never re-pins right after unpin().
  ok("scroll: queued stationary scroll at bottom after unpin stays unpinned", s({ pinned: false, prevTop: 1000, top: 1000 }) === false);
  // Streaming growth before an async scroll event lands never falsely unpins.
  ok("scroll: streaming growth while pinned stays pinned", s({ pinned: true, prevTop: 1000, top: 1000, height: 1750 }) === true);
  // Collapsing content above while pinned clamps top down with gap 0: stays pinned.
  ok("scroll: content shrinking while pinned stays pinned at gap 0", s({ pinned: true, prevTop: 1000, top: 800, height: 1400 }) === true);
  // After wheel unpinned at the bottom, the first 1-2px upward tick never re-pins.
  ok("scroll: first 2px upward tick after wheel unpin stays unpinned", s({ pinned: false, prevTop: 1000, top: 998 }) === false);
  // Stationary 10px above bottom stays unpinned (no re-pin until scrolling down).
  ok("scroll: stationary within REPIN_GAP stays unpinned", s({ pinned: false, prevTop: 990, top: 990 }) === false);
  // Scrolling down into REPIN_GAP re-pins; stopping above REPIN_GAP stays unpinned.
  ok("scroll: scrolling down into REPIN_GAP re-pins", s({ pinned: false, prevTop: 900, top: 1000 - REPIN_GAP }) === true);
  ok("scroll: scrolling down above REPIN_GAP stays unpinned", s({ pinned: false, prevTop: 900, top: 1000 - REPIN_GAP - 5 }) === false);
  // Scrolling down all the way to the bottom re-pins.
  ok("scroll: scrolling down to the bottom re-pins", s({ pinned: false, prevTop: 980, top: 1000 }) === true);
}

{
  const usage = (extra: Record<string, unknown>) => play([{ seq: 0, kind: "usage", input_tokens: 2, cache_read_tokens: 300_000, cache_creation_tokens: 100_000, output_tokens: 50, cost_usd: 0.1, ...extra }]);
  const c = usage({ context_tokens: 120_000, context_window: 200_000 });
  const g = contextGauge(c.usage);
  ok("context: the ring is the last call's context over the window, not the turn's summed input", g?.frac === 0.6 && g.label === "120k" && !g.warn, g);
  ok("context: its tooltip names both and the turn's tokens", !!g?.title.includes("120k of 200k") && g.title.includes("400,002 tokens in"), g?.title);
  ok("context: warm from 80%", contextGauge(usage({ context_tokens: 170_000, context_window: 200_000 }).usage)?.warn === true);
  ok("context: an older relay (no context fields) draws no ring", contextGauge(usage({}).usage) === null);
  apply(c, { op: "event", event: { seq: 1, kind: "compact", trigger: "auto", pre_tokens: 120_000, post_tokens: 20_000 } });
  ok("context: compaction shrinks the ring to what it left", contextGauge(c.usage)?.label === "20k", c.usage);
}

// tool_progress: Claude's count of how long a call has run. It draws
// nothing of its own; the call's fold says it.
{
  const c = fresh();
  let seq = 0;
  const ev = (e: Record<string, unknown>) => apply(c, { op: "event", event: { seq: seq++, ...e } as Ev });
  ev({ kind: "message_start", message_id: "m" });
  ev({ kind: "tool_call", id: "b1", name: "Bash", input: { command: "sleep 90" }, message_id: "m" });
  ev({ kind: "tool_call", id: "a1", name: "Agent", input: { description: "Review" }, message_id: "m" });
  ev({ kind: "task", phase: "started", task_id: "t1", tool_use_id: "a1", description: "Review", task_type: "local_agent" });
  const tool = (id: string) => c.items.find((x): x is Tool => x.k === "tool" && x.id === id)!;
  ok("progress: a running call says no time before Claude counts it", toolState(tool("b1")).word === "running");
  ev({ kind: "tool_progress", tool_use_id: "b1", tool_name: "Bash", elapsed_s: 12, at: 1_000_000 });
  ok("progress: a running call says how long by Claude's count", toolState(tool("b1")).word === "running · 12s", toolState(tool("b1")));
  ok("progress: it keeps when Claude said it", tool("b1").progress?.at === 1_000_000);
  ev({ kind: "tool_progress", tool_use_id: "a1", tool_name: "Agent", elapsed_s: 60, heartbeat: true });
  ok("progress: a heartbeat times its Agent call", toolState(tool("a1")).word === "running · 1m00s", toolState(tool("a1")));
  ev({ kind: "tool_progress", tool_use_id: "a1", tool_name: "Agent", elapsed_s: 3725, heartbeat: true });
  ok("progress: hours", toolState(tool("a1")).word === "running · 1h02m", toolState(tool("a1")));
  ev({ kind: "tool_progress", tool_use_id: "nope", tool_name: "Bash", elapsed_s: 5 });
  ok("progress: none of it is drawn raw", !c.items.some((x) => x.k === "raw"), c.items.map((x) => x.k));
  ev({ kind: "tool_result", tool_use_id: "b1", content: "", is_error: false });
  ev({ kind: "tool_progress", tool_use_id: "b1", tool_name: "Bash", elapsed_s: 99 });
  ok("progress: a late line does not move a finished call", tool("b1").progress?.s === 12 && toolState(tool("b1")).word === "done");
}

// informational: system/informational notices become visible cards, not raw.
{
  const c = fresh();
  let seq = 0;
  const ev = (e: Record<string, unknown>) => apply(c, { op: "event", event: { seq: seq++, ...e } as Ev });
  ev({ kind: "sent", id: "u1", text: "check the cache" });
  ev({ kind: "text", message_id: "m1", index: 0, text: "Done." });
  ev({ kind: "turn_end", status: "completed", reason: "end_turn" });
  ev({ kind: "informational", content: "Stop says: ~258k tokens re-cached last turn [eval-builder]: the cache had gone cold", level: "notice" });
  ev({ kind: "informational", content: "   ", level: "notice" });
  const infos = c.items.filter((x) => x.k === "info");
  ok("informational: produces an info item, not raw, and skips blank content", infos.length === 1 && !c.items.some((x) => x.k === "raw"), c.items);
  ok("informational: preserves content and level", infos[0]?.k === "info" && infos[0].level === "notice" && infos[0].content.includes("re-cached last turn"), infos[0]);
  const units = groupTurns(c.items, { breaks: c.turnBreaks });
  ok("informational: post-turn notice stays attached to the turn outside the fold", units.length === 1 && units[0].k === "turn" && units[0].body.some((x) => x.k === "info") && units[0].activity.length === 0, units);
  ok("informational: tone and label helpers", infoTone("notice") === "info" && infoTone("warning") === "warn" && infoTone("error") === "bad" && infoLabel("notice") === "Notice" && infoLabel("") === "Notice");
}

// permission_denied: Claude Code refused a call without asking. The call's
// card says who refused it, in that decider's words.
{
  const c = fresh();
  let seq = 0;
  const ev = (e: Record<string, unknown>) => apply(c, { op: "event", event: { seq: seq++, ...e } as Ev });
  const why = "Dangerous rm operation on possibly-empty variable path: $S/* in `rm -f $S/*`";
  ev({ kind: "tool_call", id: "p1", name: "Bash", input: { command: "rm -f $S/*" } });
  ev({ kind: "permission_denied", tool_use_id: "p1", tool: "Bash", by: "safetyCheck", reason: why, raw: "{}" });
  ev({ kind: "tool_result", tool_use_id: "p1", content: "Permission for this command was denied", is_error: true });
  const t = c.items[0];
  ok("denied: one entry, a refusal card, nothing raw", c.items.length === 1 && t.k === "tool" && isRefusedTool(t) && toolShape(t, false) === "deny", c.items);
  if (t.k === "tool") {
    ok("denied: it names the safety check, not a hook", toolState(t).word === "refused by Claude Code's safety check" && refusedTitle(t.hook!, t.name) === "Claude Code's safety check refused this Bash call", toolState(t));
    ok("denied: the reason is whole, and raw keeps the line", refusalParts(t.hook!).message === why && refusalParts(t.hook!).on === "" && t.hook!.raw === "{}", t.hook);
  }
  const who = (by: string) => refusedTitle({ by }, "Edit");
  ok("denied: each decider is named", who("classifier") === "Auto mode refused this Edit call" && who("rule") === "A permission rule refused this Edit call" && who("mode") === "The permission mode refused this Edit call");
  ok("denied: a decider this page does not know is Claude Code", who("brand_new") === "Claude Code refused this Edit call" && who("") === "Claude Code refused this Edit call");
  // Auto mode's check gave no verdict: blocked all the same, but no decision.
  const mute = { decision: "deny", by: "classifier", reason: "Classifier unavailable" };
  ok("denied: a check that gave no answer is not a refusal", refusedTitle(mute, "Bash") === "Auto mode's check gave no answer, so this Bash call did not run"
    && toolState({ ...(t as Extract<typeof t, { k: "tool" }>), hook: { ...mute, raw: "" } }).word === "blocked, no answer from auto mode's check"
    && refusalParts(mute).message.includes("does not mean the call was unsafe") && refusalParts(mute).message.endsWith("Claude Code said: Classifier unavailable"), refusalParts(mute));
  ok("denied: every no-answer wording Claude Code uses", ["Classifier unavailable - blocking for safety", "Classifier transcript exceeded context window", "Classifier request aborted", "Classifier verdict out of date - blocking for a retry", "Classifier request blocked by a safety monitor - no verdict, do not retry"].every((reason) => noVerdict({ by: "classifier", reason })));
  ok("denied: a real decision keeps its words", !noVerdict({ by: "classifier", reason: "Deletes files the user did not name" }) && !noVerdict({ by: "rule", reason: "Classifier unavailable" }));
  // Inside a subagent the card sits under its call.
  ev({ kind: "tool_call", id: "a1", name: "Agent", input: {} });
  ev({ kind: "tool_call", id: "p2", name: "Bash", input: { command: "x" }, parent: "a1" });
  const ch = ev({ kind: "permission_denied", tool_use_id: "p2", tool: "Bash", by: "classifier", reason: "no" });
  ok("denied: a subagent's refusal redraws its Agent call", ch.items.has("tool:a1") && c.items.length === 2, [...ch.items]);
  // A hook's words win, and a refusal with no call here is still said.
  ev({ kind: "tool_call", id: "p3", name: "Bash", input: {} });
  ev({ kind: "hook_outcome", tool_use_id: "p3", decision: "deny", reason: "PreToolUse:Bash hook error: guard: no" });
  ev({ kind: "permission_denied", tool_use_id: "p3", tool: "Bash", by: "other", reason: "denied" });
  const p3 = c.items[2];
  ok("denied: a hook's own words stay", p3.k === "tool" && toolState(p3).word === "refused by a hook", p3);
  ev({ kind: "permission_denied", tool_use_id: "gone0", tool: "Bash", by: "classifier", reason: "Classifier unavailable" });
  const lone = c.items[c.items.length - 1];
  ok("denied: no answer and no call here is said plainly too", lone.k === "info" && lone.content === "Auto mode's check gave no answer, so this Bash call did not run: Classifier unavailable", lone);
  ev({ kind: "permission_denied", tool_use_id: "gone", tool: "Write", by: "rule", reason: "Write is denied" });
  const last = c.items[c.items.length - 1];
  ok("denied: without its call it is a warning", last.k === "info" && last.level === "warning" && last.content === "A permission rule refused this Write call: Write is denied", last);
}

// The line Claude Code writes for Claude about an image it shrank: its size
// goes on the call that read the image, not in the feed as a line.
{
  const c = fresh();
  let seq = 0;
  const ev = (e: Record<string, unknown>) => apply(c, { op: "event", event: { seq: seq++, ...e } as Ev });
  const line = "[Image: original 1360x6711, displayed at 522x2576. Multiply coordinates by 2.61 to map to original image.]";
  const words = "1360 × 6711 image, shown to Claude at 522 × 2576 (38% size)";
  ev({ kind: "tool_call", id: "i1", name: "Read", input: { file_path: "/tmp/a.png" } });
  ev({ kind: "tool_result", tool_use_id: "i1", content: "", is_error: false });
  const ch = ev({ kind: "note", text: line });
  const t = c.items[0];
  ok("image: the size is on the Read, with no line of its own", c.items.length === 1 && t.k === "tool" && !!t.image && imageSizeText(t.image) === words, c.items);
  ok("image: the call is redrawn", ch.items.has("tool:i1"));
  // A subagent's goes on its own call, whatever the main thread did last.
  ev({ kind: "tool_call", id: "a1", name: "Agent", input: {} });
  ev({ kind: "tool_call", id: "i2", name: "Read", input: {}, parent: "a1" });
  ev({ kind: "tool_result", tool_use_id: "i2", content: "", is_error: false, parent: "a1" });
  ev({ kind: "tool_call", id: "b1", name: "Bash", input: {} });
  ev({ kind: "tool_result", tool_use_id: "b1", content: "", is_error: false });
  ev({ kind: "note", text: line, parent: "a1" });
  const a = c.items[1];
  const kid = a.k === "tool" ? a.children[0] : undefined;
  ok("image: a subagent's size is on its own Read", a.k === "tool" && a.children.length === 1 && kid?.k === "tool" && kid.image?.w === 1360 && !(c.items[2] as Tool).image, a);
  // After text output or the person's message it is about no call: a note in plain words.
  ev({ kind: "tool_call", id: "b2", name: "Bash", input: {} });
  ev({ kind: "tool_result", tool_use_id: "b2", content: "out", is_error: false });
  ev({ kind: "note", text: line });
  const n1 = c.items[c.items.length - 1];
  ok("image: with no image result it is a plain note", n1.k === "note" && n1.text === words, n1);
  ev({ kind: "sent", id: "u1", text: "see this" });
  const before = c.items.length;
  ev({ kind: "note", text: "[Image: source: /tmp/Screenshot at 1.00 PM.png]\n[Image: source: /tmp/b.png]" });
  ok("image: a pasted image's path draws nothing", c.items.length === before);
  ok("image: other notes are left alone", imageNote("[Image: broken]") === null && imageNote(`${line}\nand more`) === null && imageNote("Set model") === null);
}

console.log(`chat probe: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
