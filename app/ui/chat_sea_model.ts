// The sea behind a chat's status row, with no DOM: which scene a turn's
// step plays, how long one stays before the next may cut in, and what the
// row says when the turn comes in. chat_sea.ts draws it; chat_sea_probe.ts
// tests it. Pure: types only from the chat's model.
import type { BusyStep, Chat, Tool } from "./chat_model";

/** What the strip shows. The boat is the same one in all of them: only its
 *  crew, or what is around it, changes.
 *  sail     under way: reading, writing the reply, an MCP call, compacting
 *  think    the sea gives way to a chart, and a course is plotted on it
 *  search   a lighthouse sweeps the water
 *  edit     a sailor planes the rail
 *  write    a new file: the side goes on, a plank at a time
 *  run      a command: two sailors heave the anchor up
 *  squall   the API is being retried
 *  needs    a card waits for the person: an amber flag
 *  port     the turn ended well: the boat runs in to a jetty
 *  ""       nothing: the plain row */
export type Scene = "" | "sail" | "think" | "search" | "edit" | "write" | "run" | "squall" | "needs" | "port";

const TOOL_SCENES: Record<string, Scene> = {
  Grep: "search", Glob: "search", WebSearch: "search",
  Edit: "edit", MultiEdit: "edit", NotebookEdit: "edit",
  Write: "write",
  Bash: "run",
};

/** The scene for what Claude is doing now. */
export function sceneOf(step: BusyStep): Scene {
  if (step.at === "retry") return "squall";
  if (step.at === "think") return "think";
  return (step.at === "tool" && Object.hasOwn(TOOL_SCENES, step.tool) && TOOL_SCENES[step.tool]) || "sail";
}

/** At most this many boats sail with the main one; the row has room for no more. */
export const MAX_MATES = 3;

const AGENTS = new Set(["Agent", "Task", "Workflow"]);

/** What runs beside Claude: how many agents (`mates`, a boat each; a
 *  workflow's are its own running ones, or one before it lists them), and
 *  whether anything else runs on in the background (a server: the buoy).
 *  `inFlight` is chat_model's isInFlight. */
export function company(c: Chat, inFlight: (t: Tool) => boolean): { mates: number; buoy: boolean } {
  let mates = 0;
  let buoy = c.shells > 0;
  for (const it of c.items) {
    if (it.k !== "tool" || !inFlight(it)) continue;
    if (AGENTS.has(it.name)) {
      mates += Math.max(1, (it.task?.workflow?.agents ?? []).filter((a) => a.state === "start" || a.state === "progress").length);
    } else if (it.result) buoy = true; // its call returned and it runs on
  }
  return { mates, buoy };
}

/** What the row shows at a time: the scene, and the word that goes with it.
 *  `steady` is a sail that is no pause, though it has no story: compacting. */
export type Cue = { scene: Scene; word: string; steady?: boolean };

/** How long each scene takes to tell itself once, ms (chat_sea.css: its
 *  keyframes' own length). A scene is only left as it ends one: the anchor is
 *  up, the plane is back at the stern. Sailing has no story, only a least. */
export const LOOP_MS: Partial<Record<Scene, number>> = { sail: 3200, think: 5400, search: 4200, edit: 5400, write: 5800, run: 4800 };
/** How long a scene moves before it holds still, about six seconds: while
 *  anything on the page moves, WebKit wakes the app for every frame of the
 *  display (docs/PERF.md). Each stops where its picture says the most: the
 *  planks laid, the course drawn to its X, the light full on the water. */
export const REST_MS: Record<Exclude<Scene, "">, number> = { sail: 6000, think: 4600, search: 6300, edit: 6500, write: 4900, run: 6000, needs: 6000, squall: 6000, port: 6000 };
/** A pause between calls this short is part of the work: the scene goes on. */
export const GAP_MS = 5000;
/** A thought this short is a pause too; a longer one gets out the chart. */
export const THINK_MS = 3000;
/** A new word in the same scene waits this long: only the text changes. */
export const WORD_MS = 1500;

/** Scenes that are news to the person: they cut in, and end, at once. */
const NOW = new Set<Scene>(["", "needs", "port", "squall"]);
/** Scenes of work on something: even a call that returned at once earns one. */
const WORK = new Set<Scene>(["search", "edit", "write", "run"]);

/** Turns what Claude does, which may change several times a second, into
 *  scenes a person can watch. Most calls return in under a second: shown as
 *  they come, more than half the scenes were cut off before they had done
 *  anything. Times are the caller's clock, in ms. */
export class Pacer {
  cur: Cue = { scene: "", word: "" };
  private since = 0;
  private worded = 0;
  private want: Cue = { scene: "", word: "" };
  private wantedAt = 0;
  /** When Claude last went from work to a pause or a thought. */
  private restAt = 0;
  /** The last pause since then. */
  private idle: Cue | null = null;
  /** The newest work not shown yet, though it may be over. */
  private work: Cue | null = null;

  /** What Claude does now. */
  ask(cue: Cue, now: number): void {
    if (cue.scene !== this.want.scene) {
      this.wantedAt = now;
      if (this.want.scene !== "sail" && this.want.scene !== "think") {
        this.restAt = now;
        this.idle = null;
      }
    }
    if (cue.scene === "sail") this.idle = cue;
    this.want = cue;
    if (WORK.has(cue.scene)) this.work = cue;
    else if (NOW.has(cue.scene)) this.work = null;
  }

  /** Forget the turn: another chat shows next. */
  reset(): void {
    this.work = null;
  }

  /** What to show at `now`, or how long until that may change. */
  due(now: number): { cue: Cue } | { wait: number } | null {
    const { cur, want } = this;
    const cue = NOW.has(want.scene) ? want : this.work ?? want;
    if (cue.scene === cur.scene && cue.word === cur.word) {
      if (!this.work) return null;
      // Its scene is on already: what Claude does since is next.
      this.work = null;
      return this.due(now);
    }
    if (NOW.has(cue.scene) || NOW.has(cur.scene)) return { cue };
    if (cue.scene === cur.scene) return this.after(this.worded + WORD_MS, now, cue);
    // Work, or something with no wait of its own.
    if (cue !== want || cue.steady || (cue.scene !== "sail" && cue.scene !== "think")) return this.after(this.end(now, now), now, cue);
    // Nothing but a pause so far: it must last to end a scene.
    const at = this.end(this.wantedAt + (cue.scene === "sail" ? GAP_MS : THINK_MS), now);
    // Short thoughts and pauses in turn still add up to the end of work, but
    // to a pause: only a thought that lasts gets out the chart.
    if (WORK.has(cur.scene) && this.idle) {
      const rest = this.end(this.restAt + GAP_MS, now);
      if (rest < at) return this.after(rest, now, this.idle);
    }
    return this.after(at, now, cue);
  }

  /** When the scene on now can be left, from `from` on. Sailing can be at any
   *  time after its least; a story, as it ends (a timer may be a little late
   *  for that), and never before its first end. Once it holds still there is
   *  no story left to wait for. */
  private end(from: number, now: number): number {
    const loop = LOOP_MS[this.cur.scene] ?? 0;
    const at = Math.max(from, now) - this.since;
    const rest = this.cur.scene ? Math.max(REST_MS[this.cur.scene], loop) : 0;
    if (at >= rest) return this.since + at;
    if (this.cur.scene === "sail") return this.since + Math.max(at, loop);
    return this.since + (at % loop < 150 && at >= loop ? at : Math.min(rest, Math.max(1, Math.ceil(at / loop)) * loop));
  }

  private after(at: number, now: number, cue: Cue): { cue: Cue } | { wait: number } {
    return at <= now ? { cue } : { wait: at - now };
  }

  /** `cue` shows from `now`. */
  shown(cue: Cue, now: number): void {
    if (cue.scene !== this.cur.scene) this.since = now;
    this.worded = now;
    this.cur = cue;
    this.work = null;
  }
}

/** How long the boat lies at the jetty before the row goes quiet. */
export const PORT_MS = 7000;

/** How long a turn took, in the row's few characters; "" when not known. */
export function tookWord(ms: number): string {
  if (!(ms > 0)) return "";
  const s = Math.round(ms / 1000);
  if (s < 1) return "";
  if (s < 60) return `${s}s`;
  const m = Math.floor(s / 60);
  if (m < 60) return s % 60 ? `${m}m ${s % 60}s` : `${m}m`;
  return m % 60 ? `${Math.floor(m / 60)}h ${m % 60}m` : `${Math.floor(m / 60)}h`;
}

/** The row's word when the boat comes in. */
export function portWord(ms: number): string {
  const t = tookWord(ms);
  return t ? `Made port · ${t}` : "Made port";
}

export type Sky = "dawn" | "day" | "dusk" | "night";

/** The sky at a local hour, on the Dock shelf's own hours (render.js). */
export function skyAt(hour: number): Sky {
  return hour >= 5 && hour < 8 ? "dawn" : hour >= 8 && hour < 18 ? "day" : hour >= 18 && hour < 21 ? "dusk" : "night";
}
