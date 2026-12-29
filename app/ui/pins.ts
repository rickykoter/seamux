// "Next up": the workspaces the person pinned to the top of the Dock's board,
// in their order. Kept on this Mac (localStorage), like the board's folds.
// Pure, so pins_probe.ts checks it with no page.

/** The most cards pinned at once: more is a second board. */
export const PIN_MAX = 3;
export const PINS_KEY = "seamux.board.pins";

/** A pin holds the worktree too: a parked workspace comes back under a new
 *  id, and its pin follows it. */
export type Pin = { id: string; cwd: string };
type Row = { id?: unknown; cwd?: unknown; famkid?: unknown };

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** What was kept, or none when it does not read. */
export function parse(raw: string | null): Pin[] {
  try {
    const v = JSON.parse(raw ?? "[]") as unknown;
    if (!Array.isArray(v)) return [];
    return v.filter((p): p is Pin => !!p && typeof p.id === "string" && !!p.id && typeof p.cwd === "string").map((p) => ({ id: p.id, cwd: p.cwd }));
  } catch {
    return [];
  }
}

/** The pins that have a card on this board, by its row's id now, in order. A
 *  child sits in its family's card and is never pinned apart from it. */
export function onBoard(pins: Pin[], rows: Row[]): Pin[] {
  const cards = rows.filter((r) => str(r.id) && r.famkid !== true);
  const out: Pin[] = [];
  for (const p of pins) {
    const r = cards.find((r) => r.id === p.id) ?? cards.find((r) => !!p.cwd && r.cwd === p.cwd && !pins.some((q) => q.id === r.id));
    if (r && !out.some((o) => o.id === r.id)) out.push({ id: str(r.id), cwd: str(r.cwd) || p.cwd });
  }
  return out.slice(0, PIN_MAX);
}

/** The pins after one act on `id`. "pin" adds it last, letting go of pins
 *  whose workspace is gone; "to" puts it `at` a place. An act that makes no
 *  sense leaves them as they were. */
export function act(pins: Pin[], rows: Row[], id: string, what: string, at = 0): Pin[] {
  const now = onBoard(pins, rows);
  const i = now.findIndex((p) => p.id === id);
  if (what === "pin") {
    const row = rows.find((r) => r.id === id && r.famkid !== true);
    return i >= 0 || !row || now.length >= PIN_MAX ? pins : [...now, { id, cwd: str(row.cwd) }];
  }
  if (i < 0) return pins;
  const rest = now.filter((_, k) => k !== i);
  if (what === "unpin") return rest;
  const to = what === "up" ? i - 1 : what === "down" ? i + 1 : what === "to" ? at : i;
  if (!Number.isInteger(to) || to < 0 || to > rest.length || to === i) return pins;
  return [...rest.slice(0, to), now[i], ...rest.slice(to)];
}
