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
  let known = 0;
  let shells = 0;
  for (const it of c.items) {
    if (it.k !== "tool" || !inFlight(it)) continue;
    if (AGENTS.has(it.name)) {
      known++;
      mates += Math.max(1, (it.task?.workflow?.agents ?? []).filter((a) => a.state === "start" || a.state === "progress").length);
    } else if (it.result) shells++;
  }
  // The relay's own count covers agents and shells alike, and one started
  // before this page's first event has no call here.
  return { mates, buoy: shells > 0 || c.background > known + shells };
}

/** What the row shows at a time: the scene, and the word that goes with it. */
export type Cue = { scene: Scene; word: string };

/** A scene stays at least this long, so a run of quick reads and edits
 *  plays as one or two scenes and not a flicker of them. */
export const SCENE_MS = 1800;
/** A new word in the same scene waits less: only the text changes. */
export const WORD_MS = 700;

/** Scenes that are news to the person: they cut in, and end, at once. */
const NOW = new Set<Scene>(["", "needs", "port", "squall"]);

/** How long `next` must still wait when `cur` has shown for `shown` ms; 0 is now. */
export function holdFor(cur: Cue, next: Cue, shown: number): number {
  if (cur.scene === next.scene && cur.word === next.word) return 0;
  if (NOW.has(cur.scene) || NOW.has(next.scene)) return 0;
  return Math.max(0, (cur.scene === next.scene ? WORD_MS : SCENE_MS) - shown);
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
