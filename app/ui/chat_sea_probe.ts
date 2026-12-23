// node app/ui/chat_sea_probe.ts — the sea behind a chat's status row with no
// DOM (chat_sea_model.ts): the scene each step plays, played through the
// chat's own model, who sails along, how long a scene stays, and the row's
// words at a turn's end. A pure module, which Node runs as TypeScript.
import { apply, busyStep, busyWord, fresh, isInFlight, type Chat, type Line } from "./chat_model.ts";
import { MAX_MATES, SCENE_MS, WORD_MS, company, holdFor, portWord, sceneOf, skyAt, tookWord, type Cue } from "./chat_sea_model.ts";

let pass = 0;
let fail = 0;
function ok(name: string, cond: boolean, extra?: unknown): void {
  if (cond) pass++;
  else {
    fail++;
    console.log(`  FAIL ${name}${extra !== undefined ? "  :: " + JSON.stringify(extra) : ""}`);
  }
}

let seq = 0;
const ev = (c: Chat, e: Record<string, unknown>) => apply(c, { op: "event", event: { seq: seq++, ...e } } as Line);
const turn = () => {
  const c = fresh();
  seq = 0;
  ev(c, { kind: "sent", id: "u", text: "go" });
  return c;
};
const call = (c: Chat, id: string, name: string, input = {}) => ev(c, { kind: "tool_call", id, name, input, message_id: "m" });
const result = (c: Chat, id: string) => ev(c, { kind: "tool_result", tool_use_id: id, content: "", is_error: false });

// ---- each step's scene, and that its word agrees ----
{
  const c = turn();
  const at = () => `${sceneOf(busyStep(c))}: ${busyWord(c)}`;
  ok("scene: nothing running is plain sailing", at() === "sail: Under way", at());
  ev(c, { kind: "thinking_delta", message_id: "m", index: 0, text: "hm" });
  ok("scene: a thought plots a course", at() === "think: Plotting a course", at());
  ev(c, { kind: "thinking", message_id: "m", index: 0, text: "hm" });
  for (const [name, want] of [
    ["Grep", "search: Sweeping the light"], ["Glob", "search: Sweeping the light"], ["WebSearch", "search: Scanning the horizon"],
    ["Edit", "edit: Shaping the hull"], ["MultiEdit", "edit: Shaping the hull"], ["NotebookEdit", "edit: Shaping the hull"],
    ["Write", "write: Laying planks"], ["Bash", "run: Hauling anchor"], ["Read", "sail: Reading the charts"],
    ["Agent", "sail: Sending a crew ashore"], ["mcp__x__y", "sail: Signalling another ship"], ["toString", "sail: Under way"],
  ]) {
    call(c, name, name);
    ok(`scene: ${name}`, at() === want, at());
    result(c, name);
  }
  ev(c, { kind: "status", status: "compacting" });
  ok("scene: compacting is plain sailing, said plainly", at() === "sail: Compacting", at());
  ev(c, { kind: "status", status: "" });
  c.status = "retrying · 2 of 10";
  ok("scene: a retry is a squall", sceneOf(busyStep(c)) === "squall");
}

// ---- who sails along ----
{
  const c = turn();
  const who = () => company(c, isInFlight);
  ok("company: none at first", who().mates === 0 && !who().buoy, who());
  call(c, "b", "Bash", { command: "npm run dev", run_in_background: true });
  ev(c, { kind: "background", count: 1 });
  ok("company: a background server is a buoy", who().mates === 0 && who().buoy, who());
  call(c, "a1", "Agent", { description: "x" });
  ok("company: an agent is a boat", who().mates === 1, who());
  call(c, "a2", "Agent", { description: "y", run_in_background: true });
  ev(c, { kind: "task", phase: "started", task_id: "t2", tool_use_id: "a2", description: "y", task_type: "local_agent" });
  result(c, "a2");
  ev(c, { kind: "background", count: 3 });
  ok("company: a background agent is a boat too, and not a second buoy", who().mates === 2 && who().buoy, who());
  ev(c, { kind: "background", count: 2 });
  result(c, "a1");
  ok("company: an agent that finished sails off", who().mates === 1 && who().buoy, who());
  const w = turn();
  call(w, "a", "Agent");
  ev(w, { kind: "background", count: 1 });
  ok("company: an agent the relay counts too is no buoy", company(w, isInFlight).mates === 1 && !company(w, isInFlight).buoy, company(w, isInFlight));
  call(w, "d", "Bash", { command: "npm run dev", run_in_background: true });
  ev(w, { kind: "task", phase: "started", task_id: "td", tool_use_id: "d", description: "dev", task_type: "local_bash" });
  result(w, "d");
  ok("company: a server its own events name is a buoy", company(w, isInFlight).buoy, company(w, isInFlight));
  ok("company: the row has room for a few", MAX_MATES === 3);
}

// ---- how long a scene stays ----
{
  const cue = (scene: Cue["scene"], word = "w"): Cue => ({ scene, word });
  ok("hold: the same cue is no change", holdFor(cue("run"), cue("run"), 0) === 0);
  ok("hold: a new scene waits for the last one's time", holdFor(cue("edit"), cue("run"), 300) === SCENE_MS - 300);
  ok("hold: and then cuts in at once", holdFor(cue("edit"), cue("run"), SCENE_MS + 1) === 0);
  ok("hold: a new word in the same scene waits less", holdFor(cue("sail", "a"), cue("sail", "b"), 0) === WORD_MS);
  for (const s of ["needs", "port", "squall", ""] as const) {
    ok(`hold: ${s || "nothing"} cuts in at once`, holdFor(cue("run"), cue(s), 0) === 0);
    ok(`hold: ${s || "nothing"} ends at once`, holdFor(cue(s), cue("run"), 0) === 0);
  }
}

// ---- a turn's end ----
{
  const c = turn();
  ok("end: none yet", c.lastEnd === null);
  ev(c, { kind: "turn_end", status: "completed", reason: "completed", result: "", duration_ms: 72_300 });
  ok("end: how it ended and its time are kept", c.lastEnd?.status === "completed" && c.lastEnd.ms === 72_300, c.lastEnd);
  ok("end: the row says both", portWord(72_300) === "Made port · 1m 12s", portWord(72_300));
  ok("end: with no time, only that", portWord(0) === "Made port", portWord(0));
  ok("took", ["", "12s", "1m", "1m 5s", "59m 59s", "1h", "1h 1m"].join() === [400, 12_000, 60_000, 65_000, 3_599_000, 3_600_000, 3_660_000].map(tookWord).join());
}

ok("sky: the shelf's hours", [4, 5, 7, 8, 17, 18, 20, 21].map(skyAt).join() === "night,dawn,dawn,day,day,dusk,dusk,night");

console.log(`chat sea probe: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
