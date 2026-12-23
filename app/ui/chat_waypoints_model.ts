// A chat's waypoints with no DOM (chat_waypoints.ts draws them): its
// landmarks in feed order, read from the search docs (chat_search_model.ts
// docsOf, passed in, so this module has no runtime imports) and the turns'
// diff cards. The minimap rail, the prompt jumps and the outline all read
// this one list. A pure module, which Node runs as TypeScript.
import type { FeedUnit } from "./chat_model";
import type { Doc } from "./chat_search_model";

export type WpKind = "run" | "prompt" | "edit" | "error" | "card" | "bosun" | "compact" | "pin";

/** One landmark: the entry a jump lands on (`key`), the fold it sits in
 *  (`act`, a turn key, "" outside one), its turn, and what its label says; `tool`, the tool of
 *  a running call. */
export type Waypoint = { kind: WpKind; key: string; act: string; turn: string; turnNo: number; label: string; tool?: string };

export const EDIT_TOOLS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/** Calls no running mark is drawn for: file reads and edits end too soon to
 *  watch, and a question waits on the person. */
const BRIEF = new Set([...EDIT_TOOLS, "Read", "Grep", "Glob", "LS", "NotebookRead", "ToolSearch", "TodoWrite", "AskUserQuestion", "ExitPlanMode"]);
const RUNNING = "Running · ";

/** Which kind shows when marks merge: the most pressing first. */
export const RANK: WpKind[] = ["run", "error", "pin", "card", "bosun", "edit", "prompt", "compact"];

/** The marks' words, for a merged mark's label. */
export const NAMES: Record<WpKind, [one: string, many: string]> = {
  run: ["running", "running"], prompt: ["prompt", "prompts"], edit: ["edit", "edits"], error: ["error", "errors"],
  card: ["card", "cards"], bosun: ["Bosun aside", "Bosun asides"], compact: ["compaction", "compactions"], pin: ["pin", "pins"],
};

const firstLine = (s: string, n = 80): string => {
  const l = s.replace(/^\s+/, "").split("\n")[0].trim();
  return l.length > n ? l.slice(0, n - 1) + "…" : l;
};
const base = (p: string): string => p.split("/").filter(Boolean).pop() ?? p;

/** The waypoints of a chat, in feed order. A pinned prompt or reply is a
 *  pin as well as what it is; a turn's diff card is an edit. `waiting`: the
 *  calls a permission card waits on, by entry key: they are not running. */
export function waypointsOf(docs: Doc[], units: FeedUnit[], pins: ReadonlySet<string>, waiting: ReadonlySet<string> = new Set()): Waypoint[] {
  const out: Waypoint[] = [];
  const at = (d: Doc, kind: WpKind, label: string) =>
    out.push({ kind, key: d.target, act: d.act, turn: d.turn, turnNo: d.turnNo, label });
  // Diff cards, by turn: they come after the turn's other entries.
  const diffs = new Map<string, string>();
  for (const u of units) {
    if (u.k !== "turn") continue;
    for (const b of u.body) if (b.k === "ext" && b.kind === "checkpoint" && b.evs.length > 1) diffs.set(u.key, b.key);
  }
  let lastTurn = "";
  let lastNo = 0;
  const flushDiff = () => {
    const k = diffs.get(lastTurn);
    if (k) out.push({ kind: "edit", key: k, act: "", turn: lastTurn, turnNo: lastNo, label: "This turn's changes" });
  };
  for (const d of docs) {
    if (d.turn !== lastTurn) {
      flushDiff();
      lastTurn = d.turn;
      lastNo = d.turnNo;
    }
    // A subagent's own steps land on its card: they are not landmarks.
    if (d.target !== d.key) continue;
    if (d.kind === "you") at(d, "prompt", firstLine(d.text) || "(an empty prompt)");
    if (pins.has(d.key) && (d.kind === "you" || d.kind === "claude")) at(d, "pin", `Pinned · ${firstLine(d.text, 60)}`);
    if (d.kind === "tool" && EDIT_TOOLS.has(d.tool) && !d.error) at(d, "edit", `${d.tool} · ${d.files.length ? base(d.files[0]) : d.label}`);
    if (d.running && !BRIEF.has(d.tool) && !waiting.has(d.key)) {
      at(d, "run", RUNNING + d.label);
      out[out.length - 1].tool = d.tool;
    }
    if (d.error) at(d, "error", d.kind === "end" ? firstLine(d.text) : `${d.label.split(" · ")[0]} failed · ${firstLine(d.label.split(" · ").slice(1).join(" · ") || d.text, 60)}`);
    if (d.kind === "card") at(d, "card", d.label);
    if (d.kind === "bosun") at(d, "bosun", d.label);
    if (d.kind === "compact") at(d, "compact", d.label);
  }
  flushDiff();
  return out;
}

/** Waypoints placed on the rail (`y` in px from its top), merged where
 *  they fall within `gap` px of the one before: each mark shows its most
 *  pressing kind, and says how many it holds. */
export type Mark = { y: number; kind: WpKind; items: Waypoint[]; label: string };

export function marksOf(placed: { y: number; wp: Waypoint }[], gap = 4): Mark[] {
  const sorted = [...placed].sort((a, z) => a.y - z.y);
  const out: Mark[] = [];
  for (const p of sorted) {
    const last = out[out.length - 1];
    if (last && p.y - last.y < gap) last.items.push(p.wp);
    else out.push({ y: p.y, kind: p.wp.kind, items: [p.wp], label: "" });
  }
  for (const m of out) {
    m.kind = RANK.find((k) => m.items.some((w) => w.kind === k)) ?? m.items[0].kind;
    m.label = markLabel(m.items);
  }
  return out;
}

/** A mark's label: its one waypoint's words, or what runs and a
 *  count of each other kind. */
export function markLabel(items: Waypoint[]): string {
  if (items.length === 1) return items[0].label;
  const n = new Map<WpKind, number>();
  for (const w of items) n.set(w.kind, (n.get(w.kind) ?? 0) + 1);
  // What runs is named, up to three of it: the mark is there to say so.
  const names = items.filter((w) => w.kind === "run").map((w) => w.label.slice(RUNNING.length));
  const running = !names.length ? [] : names.length === 1 ? [RUNNING + names[0]]
    : [`${names.length} running · ${names.slice(0, 3).join(", ")}${names.length > 3 ? ` +${names.length - 3}` : ""}`];
  return [...running, ...RANK.filter((k) => k !== "run" && n.has(k)).map((k) => `${n.get(k)} ${NAMES[k][n.get(k)! > 1 ? 1 : 0]}`)].join(", ");
}

/** Where a waypoint sits on a rail `track` px tall, given its entry's top
 *  in the feed's content (`top`) and the content's height. */
export function railY(top: number, height: number, track: number): number {
  if (height <= 0) return 0;
  return Math.round(Math.max(0, Math.min(1, top / height)) * Math.max(0, track - 4));
}

/** The prompt to jump to with ⌥↑ (-1) or ⌥↓ (1), from prompts' tops
 *  relative to the feed's top edge (px; a prompt jumped to sits at
 *  `at`). -1 when there is none that way. */
export function pickPrompt(tops: number[], dir: -1 | 1, at = 12): number {
  if (dir > 0) return tops.findIndex((t) => t > at + 4);
  for (let i = tops.length - 1; i >= 0; i--) if (tops[i] < at - 4) return i;
  return -1;
}

/** Whether ⌥↑ and ⌥↓ jump: from the feed, or from the composer while it is
 *  empty; never from another text box, or a composer with text in it. */
export function jumpKeysApply(where: "feed" | "composer" | "field" | "other", composerText: string): boolean {
  if (where === "feed" || where === "other") return true;
  if (where === "composer") return composerText === "";
  return false;
}

/** The pins kept for a session, whatever was stored. */
export function readPins(raw: string | null): Set<string> {
  try {
    const v = JSON.parse(raw ?? "null");
    if (Array.isArray(v)) return new Set(v.filter((x): x is string => typeof x === "string"));
  } catch {
    // A bad value starts over.
  }
  return new Set();
}

export const pinsKey = (session: string): string => `chat-pins:${session}`;

/** Pins with `key` flipped, as stored (a list, in the order pinned). */
export function togglePin(pins: ReadonlySet<string>, key: string): Set<string> {
  const n = new Set(pins);
  if (!n.delete(key)) n.add(key);
  return n;
}

// ---- the prompt outline ----

/** One outline row: a prompt, numbered from 1, with its turn's counts. A
 *  star shows when the prompt or a reply in its turn is pinned. */
export type OutlineRow = { no: number; wp: Waypoint; label: string; pinned: boolean; edits: number; errors: number; cards: number };

export function outlineOf(wps: Waypoint[]): OutlineRow[] {
  const rows: OutlineRow[] = [];
  const byTurn = new Map<string, OutlineRow>();
  for (const w of wps) {
    if (w.kind !== "prompt") continue;
    const r: OutlineRow = { no: rows.length + 1, wp: w, label: w.label, pinned: false, edits: 0, errors: 0, cards: 0 };
    rows.push(r);
    byTurn.set(w.turn, r);
  }
  for (const w of wps) {
    const r = byTurn.get(w.turn);
    if (!r) continue;
    if (w.kind === "edit") r.edits++;
    else if (w.kind === "error") r.errors++;
    else if (w.kind === "card") r.cards++;
    else if (w.kind === "pin") r.pinned = true;
  }
  return rows;
}

/** The rows a filter keeps, best first, with the matched letters of each
 *  label; an empty filter keeps all, in order. `match` is the find bar's
 *  fuzzy token match (chat_search_model.ts fuzzyTok), passed in. */
export function filterOutline(
  rows: OutlineRow[], q: string,
  match: (T: string, tok: string) => { sc: number; pos: number[] } | null,
): { row: OutlineRow; at: number[] }[] {
  const toks = q.toLowerCase().split(/\s+/).filter(Boolean);
  if (!toks.length) return rows.map((row) => ({ row, at: [] }));
  const out: { row: OutlineRow; at: number[]; sc: number }[] = [];
  for (const row of rows) {
    const T = row.label.toLowerCase();
    let sc = 0;
    const at: number[] = [];
    let ok = true;
    for (const t of toks) {
      const r = match(T, t);
      if (!r) { ok = false; break; }
      sc += r.sc;
      at.push(...r.pos);
    }
    if (ok) out.push({ row, at: at.sort((a, z) => a - z), sc });
  }
  return out.sort((a, z) => z.sc - a.sc || a.row.no - z.row.no).map(({ row, at }) => ({ row, at }));
}

/** The row for the prompt at or above the feed's top: where the outline
 *  opens. `tops` are the rows' prompts' tops relative to the feed's top. */
export function currentRow(tops: number[], at = 12): number {
  let cur = 0;
  for (let i = 0; i < tops.length; i++) if (tops[i] <= at + 4) cur = i;
  return cur;
}
