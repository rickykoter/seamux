// node app/ui/chat_sea_probe.ts — the sea behind a chat's status row with no
// DOM (chat_sea_model.ts): the scene each step plays, played through the
// chat's own model, who sails along, how long a scene stays, and the row's
// words at a turn's end. A pure module, which Node runs as TypeScript.
import { apply, busyStep, busyWord, fresh, isInFlight, type Chat, type Line } from "./chat_model.ts";
import fs from "node:fs";
import { GAP_MS, LOOP_MS, MAX_MATES, Pacer, REST_MS, THINK_MS, WORD_MS, company, portWord, sceneOf, skyAt, tookWord, type Cue } from "./chat_sea_model.ts";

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
  const relay = (...types: string[]) => ev(c, { kind: "background", count: types.length, tasks: types.map((t, i) => ({ task_id: `b${i}`, task_type: t })) });
  ok("company: none at first", who().mates === 0 && !who().buoy, who());
  call(c, "a1", "Agent", { description: "x" });
  ok("company: an agent is a boat", who().mates === 1 && !who().buoy, who());
  relay("local_bash");
  ok("company: a server with no call here is a buoy, beside a foreground agent", who().mates === 1 && who().buoy, who());
  relay("local_agent");
  ok("company: an agent the relay lists is no buoy", !who().buoy, who());
  call(c, "a2", "Agent", { description: "y", run_in_background: true });
  ev(c, { kind: "task", phase: "started", task_id: "t2", tool_use_id: "a2", description: "y", task_type: "local_agent" });
  result(c, "a2");
  ok("company: a background agent is a boat too", who().mates === 2 && !who().buoy, who());
  result(c, "a1");
  ok("company: an agent that finished sails off", who().mates === 1, who());
  call(c, "d", "Bash", { command: "npm run dev", run_in_background: true });
  ok("company: a command Claude waits on is no buoy", !who().buoy, who());
  ev(c, { kind: "task", phase: "started", task_id: "td", tool_use_id: "d", description: "dev", task_type: "local_bash" });
  result(c, "d");
  ok("company: a server its own events name is a buoy", who().buoy, who());
  apply(c, { op: "relay_gone" } as Line);
  ok("company: all of it ends with claude", who().mates === 0 && !who().buoy, who());
  ok("company: the row has room for a few", MAX_MATES === 3);
}

// ---- how long a scene stays ----
{
  const cue = (scene: Cue["scene"], word: string = scene): Cue => ({ scene, word });
  /** Plays [ms, scene] steps through the pacer as chat_sea.ts does: every
   *  scene shown, with when. */
  const play = (steps: [number, Cue][], until: number): string[] => {
    const p = new Pacer();
    const seen: string[] = [];
    const settle = (now: number) => {
      for (let d = p.due(now); d && "cue" in d; d = p.due(now)) {
        if (d.cue.scene !== p.cur.scene) seen.push(`${d.cue.scene || "off"}@${now}`);
        p.shown(d.cue, now);
      }
    };
    for (let t = 0; t <= until; t += 50) {
      for (const [at, c] of steps) if (at === t) p.ask(c, t);
      settle(t);
    }
    return seen;
  };
  const L = LOOP_MS as Record<string, number>;
  const eq = (name: string, got: string[], want: string[]) => ok(name, got.join() === want.join(), got);
  eq("pace: the first scene is there at once", play([[0, cue("run")]], 100), ["run@0"]);
  eq("pace: a scene ends its story before the next", play([[0, cue("run")], [500, cue("edit")]], 6000), ["run@0", `edit@${L.run}`]);
  eq("pace: told again, it is left as it comes to rest", play([[0, cue("run")], [L.run + 700, cue("edit")]], 12_000), ["run@0", `edit@${REST_MS.run}`]);
  eq("pace: and at once when it rests already", play([[0, cue("run")], [REST_MS.run + 700, cue("edit")]], 12_000), ["run@0", `edit@${REST_MS.run + 700}`]);
  for (const [s, ms] of Object.entries(REST_MS)) ok(`pace: ${s} moves for about six seconds`, ms >= 4500 && ms <= 6500, ms);
  eq("pace: a short pause between calls changes nothing", play([[0, cue("run")], [800, cue("sail")], [4500, cue("run")], [5300, cue("sail")], [9000, cue("run")]], 13_000), ["run@0"]);
  eq("pace: a long one goes back to sailing", play([[0, cue("run")], [800, cue("sail")]], 12_000), ["run@0", `sail@${REST_MS.run}`]);
  eq("pace: a short thought is a pause", play([[0, cue("run")], [800, cue("think")], [800 + THINK_MS - 500, cue("run")]], 12_000), ["run@0"]);
  eq("pace: a long one gets out the chart", play([[0, cue("run")], [800, cue("think")]], 12_000), ["run@0", `think@${L.run}`]);
  eq("pace: a call that was over at once still has its scene", play([[0, cue("run")], [1000, cue("edit")], [1100, cue("sail")]], 9000), ["run@0", `edit@${L.run}`]);
  const flurry = Array.from({ length: 40 }, (_, i): [number, Cue] => [i * 250, cue((["search", "sail", "edit", "think", "run", "sail"] as const)[i % 6])]);
  ok("pace: ten seconds of quick calls is a few scenes, not forty", play(flurry, 10_000).length <= 4, play(flurry, 10_000));
  for (const s of ["needs", "port", "squall", ""] as const) {
    eq(`pace: ${s || "the end"} cuts in at once`, play([[0, cue("run")], [500, cue(s)]], 600), ["run@0", `${s || "off"}@500`]);
    eq(`pace: and work not shown yet is dropped (${s || "the end"})`, play([[0, cue("run")], [400, cue("edit")], [500, cue(s)], [600, cue("sail")]], 700).slice(2), ["sail@600"]);
  }
  const p = new Pacer();
  p.shown(cue("sail", "a"), 0);
  p.ask(cue("sail", "b"), 100);
  const d = p.due(100);
  ok("pace: a new word alone waits less", !!d && "wait" in d && d.wait === WORD_MS - 100, d);
  ok("pace: a pause outlasts any quick call", GAP_MS > 3000);
  // A call that was over before its scene came on, with a thought long due.
  const late = new Pacer();
  late.shown(cue("search"), 0);
  late.ask(cue("run"), 100);
  late.ask(cue("think"), 300);
  late.shown(cue("run"), L.search);
  const next = late.due(L.search);
  ok("pace: a scene that comes on late still plays its story", !!next && "wait" in next && next.wait === L.run, next);
  const flit: [number, Cue][] = [[0, cue("run")], [100, cue("sail")]];
  for (let t = 1000; t < 20000; t += 2000) flit.push([t, cue("think")], [t + 1000, cue("sail")]);
  const flits = play(flit, 20000);
  ok("pace: short thoughts and pauses in turn still end a command's scene", flits.length === 2 && flits[1].endsWith(`@${REST_MS.run}`), flits);
  eq("pace: a blink of a thought as work ends does not get out the chart",
    play([[0, cue("run")], [100, cue("sail")], [9550, cue("think")], [9700, cue("sail")]], 16000), ["run@0", `sail@${REST_MS.run}`]);
  eq("pace: a thought that lasts does", play([[0, cue("run")], [100, cue("sail")], [2500, cue("think")]], 16000), ["run@0", `think@${REST_MS.run}`]);
  eq("pace: compacting waits for the story, not for a pause", play([[0, cue("run")], [100, { ...cue("sail"), steady: true }]], 6000), ["run@0", `sail@${L.run}`]);
  // The stories' lengths here are the stylesheet's.
  const css = fs.readFileSync(new URL("./chat_sea.css", import.meta.url), "utf8");
  for (const [scene, anim] of [["think", "plot"], ["search", "glint"], ["edit", "plane-walk"], ["write", "plank-walk"], ["run", "anchor"]]) {
    const s = Number(new RegExp(`animation: chat-sea-${anim} ([\\d.]+)s`).exec(css)?.[1]);
    ok(`pace: ${scene} is as long as its story in chat_sea.css`, Math.round(s * 1000) === L[scene], s);
  }
  // And so is every part of the quiet look's scenes.
  const quiet = fs.readFileSync(new URL("./chat_sea_quiet.css", import.meta.url), "utf8");
  for (const scene of ["think", "search", "edit", "write", "run"]) {
    const s = [...quiet.matchAll(new RegExp(`\\.on-${scene} [^{]*\\{[^}]*animation: vig-[\\w-]+ ([\\d.]+)s`, "g"))].map((m) => Math.round(Number(m[1]) * 1000));
    ok(`pace: ${scene} is as long in the quiet look`, s.length > 0 && s.every((x) => x === L[scene]), s);
  }
}

// ---- a turn's end ----
{
  const c = turn();
  ok("end: none yet", c.lastEnd === null);
  ev(c, { kind: "turn_end", status: "completed", reason: "completed", result: "", duration_ms: 72_300 });
  ok("end: how it ended and its time are kept", c.lastEnd?.ok === true && c.lastEnd.ms === 72_300, c.lastEnd);
  for (const [status, reason] of [["interrupted", "stop"], ["failed", "x"], ["completed", "refusal"], ["completed", "max_turn_requests"]]) {
    const d = turn();
    ev(d, { kind: "turn_end", status, reason, result: "", duration_ms: 9 });
    ok(`end: ${status} (${reason}) did not end well`, d.lastEnd?.ok === false, d.lastEnd);
  }
  const r = fresh();
  apply(r, { op: "hello", next_seq: 4, replay_from: 0, running: true } as Line);
  seq = 0;
  ev(r, { kind: "sent", id: "u", text: "go" });
  ev(r, { kind: "turn_end", status: "completed", reason: "completed", result: "", duration_ms: 9 });
  ok("end: a replayed one is not news", r.lastEnd === null, r.lastEnd);
  ev(r, { kind: "sent", id: "u2", text: "go" });
  seq = 4;
  ev(r, { kind: "turn_end", status: "completed", reason: "completed", result: "", duration_ms: 9 });
  ok("end: a live one after it is", r.lastEnd?.ok === true, r.lastEnd);
  ok("end: the row says both", portWord(72_300) === "Made port · 1m 12s", portWord(72_300));
  ok("end: with no time, only that", portWord(0) === "Made port", portWord(0));
  ok("took", ["", "12s", "1m", "1m 5s", "59m 59s", "1h", "1h 1m"].join() === [400, 12_000, 60_000, 65_000, 3_599_000, 3_600_000, 3_660_000].map(tookWord).join());
}

ok("sky: the shelf's hours", [4, 5, 7, 8, 17, 18, 20, 21].map(skyAt).join() === "night,dawn,dawn,day,day,dusk,dusk,night");

console.log(`chat sea probe: ${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
