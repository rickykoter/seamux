// The shapes of wall.rs's Frame and Tile: the Dock's pane feed (wall:frame).

export type Tile = {
  surface: string;
  workspace: string;
  workspace_title: string;
  label: string;
  cwd: string;
  agent: string | null;
  state: string;
  lines: string[];
  error: string | null;
  /** The workspace's colour, when it has one. */
  color: string | null;
  /** When the pane entered its current state (ms since the epoch). */
  since: number;
  /** What a native pane is running now ("cargo test"). */
  running?: string | null;
  /** A native pane rang the bell since it was last looked at. */
  bell?: boolean;
  /** A native pane's command that ended, leaving a bare shell (wall.rs Exited). */
  exited?: { command: string; code: number | null; at: number } | null;
  /** What a native Claude says the conversation is about, once it has read the first prompt. */
  topic?: string | null;
  /** Its Claude's task list, "3/5 · what is in progress" (wall.rs). */
  progress?: string | null;
  /** The workspace's pinned worktree (its root: token), "" without one. */
  root?: string;
  /** The plan this pane owns, by slug (deep-plan's owner pane). */
  owner?: string | null;
  /** The pane's cwd has left the workspace's pinned worktree. */
  outside?: boolean;
  /** What the agent's launch marked: its model, its models profile and that
   *  profile's slot map, and whether it runs ungated (wall.rs Tile). */
  model?: string | null;
  profile?: string | null;
  slots?: string | null;
  ungated?: boolean;
  /** "chat" for a chat pane (its launch marked it), absent for a terminal
   *  (wall.rs Tile). */
  view?: string | null;
  /** bash-guard holds a command in this pane for the person's OK
   *  (wall.rs Tile.held): it needs them whatever its state says. */
  held?: boolean;
};
export type Frame = { tiles: Tile[]; error: string | null };

/** Whether a live agent's pane needs the person: Claude asks, or bash-guard
 *  holds one of its commands. */
export const needsPerson = (t: { agent?: string | null; state: string; held?: boolean }): boolean =>
  t.state === "needs_input" || (!!t.held && !!t.agent && t.state !== "ended");

/** The pattern of a workspace's flag (0 plain, 1 band, 2 hoist, 3 cross),
 *  by its name, so two worktrees that share a colour still fly different
 *  flags. The board (render.js flagOf) hashes the same way. */
export function flagOf(name: string): number {
  let s = 0;
  for (let i = 0; i < name.length; i++) s = (s * 31 + name.charCodeAt(i)) % 100003;
  return s % 4;
}

/** Whether a workspace colour sits near "needs you" amber (--role-attend,
 *  #dfa000, hue 43°): Amber, Orange and Brown, Everforest's yellow.
 *  The ring round its card is then a double line, and the pane's focus ring
 *  quieter, so a solid amber stroke keeps one meaning. A grey (low
 *  saturation) never is.
 *  `hue` asks about another hue than that amber's. */
export function nearAttend(hex: string, hue = 43): boolean {
  // #rgb, #rgba, #rrggbb or #rrggbbaa, as hexOf (sheet.ts) lets through; alpha is ignored.
  const m = /^#(?:([0-9a-f]{6})(?:[0-9a-f]{2})?|([0-9a-f]{3})[0-9a-f]?)$/i.exec(hex);
  if (!m) return false;
  const h6 = m[1] ?? [...m[2]].map((c) => c + c).join("");
  const [r, g, b] = [0, 2, 4].map((i) => parseInt(h6.slice(i, i + 2), 16) / 255);
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  const l = (max + min) / 2;
  const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
  if (s < 0.35) return false;
  let h = max === r ? ((g - b) / d) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  h = (h * 60 + 360) % 360;
  const off = Math.abs(h - hue);
  return Math.min(off, 360 - off) <= 22;
}

/** 45s, 4m, 1h 5m, 2d: how long, short. */
export function ago(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  if (s < 60) return "<1m";
  const m = Math.floor(s / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return m % 60 ? `${h}h ${m % 60}m` : `${h}h`;
  return `${Math.floor(h / 24)}d`;
}
