// Back and forward through what a pane has shown, as a browser keeps it: the
// Dock's side column (sheet.ts) and the Lookout tab (review.ts) hold one
// each. No DOM, so navstack_probe.ts can run it under node.

/** One place: `key` says which tab or review, `path` where in its page, `y`
 *  how far down the page was when it was left. */
export type Stop = { key: string; path?: string; y?: number };

const MAX = 60;

export class NavStack<T extends Stop> {
  private stops: T[] = [];
  private at = -1;

  current(): T | undefined {
    return this.stops[this.at];
  }

  /** Now at `s`: what was ahead goes. The same place again is no new stop. */
  visit(s: T): void {
    const c = this.current();
    if (c && c.key === s.key && (c.path === s.path || s.path === undefined)) return;
    // A page's first word of where it is: the same stop, better known.
    if (c && c.key === s.key && c.path === undefined) {
      this.stops[this.at] = { ...c, ...s };
      return;
    }
    this.stops = [...this.stops.slice(0, this.at + 1), s].slice(-MAX);
    this.at = this.stops.length - 1;
  }

  /** The current stop's page says where it is (a load, a live reload). */
  amend(key: string, path: string): void {
    const c = this.current();
    if (c && c.key === key) c.path = path;
  }

  /** The current stop is about to be left, `y` down its page. */
  leave(key: string, y: number): void {
    const c = this.current();
    if (c && c.key === key) c.y = y;
  }

  /** The nearest stop `by` (-1 back, 1 forward) that still `stands`. */
  peek(by: 1 | -1, stands: (s: T) => boolean): T | undefined {
    for (let i = this.at + by; i >= 0 && i < this.stops.length; i += by) if (stands(this.stops[i])) return this.stops[i];
    return undefined;
  }

  go(by: 1 | -1, stands: (s: T) => boolean): T | undefined {
    const s = this.peek(by, stands);
    if (s) this.at = this.stops.indexOf(s);
    return s;
  }

  clear(): void {
    this.stops = [];
    this.at = -1;
  }
}

/** The pages whose frames report where they are (crew-board's inject/nav.js). */
const KINDS = new Set(["plan", "review", "ask", "agent", "run", "runs"]);

/** A seamux page's own path, as its frame reports it; null for anything
 *  else, so a message can never point a frame elsewhere. */
export function pagePath(p: unknown): string | null {
  if (typeof p !== "string" || p.length > 4096) return null;
  const seg = p.split("#")[0].split("?")[0].split("/");
  if (seg[0] !== "" || !KINDS.has(seg[1]) || !seg[2]) return null;
  try {
    const u = new URL(p, "http://seamux.invalid");
    return u.host === "seamux.invalid" && u.pathname + u.search + u.hash === p ? p : null;
  } catch {
    return null;
  }
}

/** Two paths on the same page: only what follows the # differs. */
export const samePage = (a: string, b: string): boolean => a.split("#")[0] === b.split("#")[0];
