// The phone's board without its page (plan phone-access): what the hub's board
// and wall say, sorted for one hand, and the questions its chats ask, with
// what became of each answer. Pure, so phone_board_probe.ts runs it in Node.
import { answerWords, permissionChoices, questionResponse, questionsOf, denyResponse, type Ev, type Line } from "./chat_model.ts";

/** A workspace, as the board gives it (crew-board's rank.rs). */
export type Row = {
  id: string; name: string; kind: string; badge: string; said: string; color: string; slug: string;
  branch: string; chips: string[]; since: number; held: { command: string; reason: string } | null;
};
/** A pane of one, as the wall gives it. */
export type Pane = { surface: string; workspace: string; chat: boolean; asks: boolean; works: boolean; since: number; label: string; cwd: string; held: boolean };

const text = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number => (typeof v === "number" ? v : 0);
type Obj = Record<string, unknown>;
const list = (v: unknown): Obj[] => (Array.isArray(v) ? v.filter((x) => x && typeof x === "object") : []);

/** The board's workspaces: its cards, and the quiet ones under them. */
export function rowsOf(board: unknown): Row[] {
  const b = (board ?? {}) as Obj;
  return [...list(b.rows), ...list(b.quiet)].map((r) => {
    const h = r.held as Obj | null | undefined;
    return {
      id: text(r.id), name: text(r.name), kind: text(r.kind), badge: text(r.badge), color: text(r.color), slug: text(r.slug), branch: text(r.branch),
      // {{…}} marks what the Mac's card makes bold.
      said: text(r.said).replace(/\{\{|\}\}/g, ""),
      chips: (Array.isArray(r.chips) ? r.chips : []).map(text), since: num(r.since),
      held: h ? { command: text(h.command), reason: text(h.reason) } : null,
    };
  });
}

export function panesOf(wall: unknown): Pane[] {
  return list((wall as Obj | null)?.tiles).map((t) => ({
    surface: text(t.surface), workspace: text(t.workspace), chat: t.view === "chat", asks: t.state === "needs_input", works: t.state === "working", since: num(t.since),
    label: text(t.topic) || text(t.label), cwd: text(t.cwd), held: t.held === true,
  }));
}

/** The increment this row's plan waits to be let go on, or "". A family
 *  child's go is its parent's to give, and is not offered. */
export function goOf(r: Row): string {
  for (const c of r.chips) {
    const m = /^go (\d+)$/.exec(c);
    if (m) return m[1];
  }
  return "";
}

/** The board in its sections. `need` has the longest wait first. */
export function sections(rows: Row[], panes: Pane[], settled: (r: Row) => boolean): { need: Row[]; broken: Row[]; working: Row[]; rest: Row[] } {
  const out = { need: [] as Row[], broken: [] as Row[], working: [] as Row[], rest: [] as Row[] };
  for (const r of rows) {
    if (r.kind === "attend") (settled(r) ? out.working : out.need).push(r);
    else if (r.kind === "wilt") out.broken.push(r);
    else if (r.kind === "running") out.working.push(r);
    else out.rest.push(r);
  }
  const at = new Map(out.need.map((r) => [r.id, sinceOf(r, panes) || Infinity]));
  out.need.sort((a, b) => at.get(a.id)! - at.get(b.id)! || 0);
  return out;
}

/** When a row began to wait: the board knows for most, its pane for the rest. */
export function sinceOf(r: Row, panes: Pane[]): number {
  const waits = panes.filter((p) => p.workspace === r.id && p.asks && p.since).map((p) => p.since);
  return r.since || (waits.length ? Math.min(...waits) : 0);
}

export function title(need: number): string {
  return need === 0 ? "Nothing needs you" : need === 1 ? "1 needs you" : `${need} need you`;
}

/** "now", "4m", "2h", "3d". */
export function ago(ms: number): string {
  const m = Math.floor(Math.max(0, ms) / 60_000);
  return m < 1 ? "now" : m < 60 ? `${m}m` : m < 1440 ? `${Math.floor(m / 60)}h` : `${Math.floor(m / 1440)}d`;
}

/** When the wall first saw the longest of its turns under way, or 0. The turn
 *  can be older: the app may have started, or a bell been seen, since. */
export function worksSince(r: Row, panes: Pane[]): number {
  const at = panes.filter((p) => p.workspace === r.id && p.works && p.since).map((p) => p.since);
  return at.length ? Math.min(...at) : 0;
}

/** "moments ago", "2 minutes ago", for a board that is not live. */
export function agoWords(ms: number): string {
  const m = Math.floor(Math.max(0, ms) / 60_000);
  const n = m < 60 ? m : Math.floor(m / 60);
  return m < 1 ? "from moments ago" : `from ${n} ${m < 60 ? "minute" : "hour"}${n === 1 ? "" : "s"} ago`;
}

/** Which rows match what was typed: every word, in its name, branch or state. */
export function find(rows: Row[], typed: string): Row[] {
  const words = typed.toLowerCase().split(/\s+/).filter(Boolean);
  return rows.filter((r) => words.every((w) => `${r.name} ${r.branch} ${r.badge} ${r.said}`.toLowerCase().includes(w)));
}

// ---- what a chat asks ----

/** What became of an answer from this phone. "lost": the connection went
 *  before the Mac said, so nobody knows yet. "missed": it did not arrive. */
export type Sent = { state: "sending" | "failed" | "lost" | "missed"; words: string; why?: string };
/** An ask that is over: answered here or elsewhere, or withdrawn. */
export type Over = { words: string; by: "phone" | "mac" | "withdrawn"; permission?: true };

/** The asks of one chat, as its relay's lines tell them. */
export class Asks {
  readonly waiting = new Map<string, Ev>();
  readonly sent = new Map<string, Sent>();
  readonly over = new Map<string, Over>();
  /** What the person was told of each that is over. */
  readonly told = new Map<string, string>();
  /** Asks that ended before the line that says who answered was read. */
  private readonly ended = new Map<string, Ev>();
  /** When the relay heard now started: another one is another count of ids. */
  private started: unknown;

  /** Hear a line (or several) of the chat's stream. True when something here changed. */
  hear(m: unknown): boolean {
    let changed = false;
    for (const l of (Array.isArray(m) ? m : [m]) as Line[]) changed = this.line(l) || changed;
    return changed;
  }

  private line(l: Line): boolean {
    if (l.op === "relay_gone") {
      const had = this.waiting.size > 0;
      this.waiting.clear();
      this.sent.clear();
      return had;
    }
    if (l.op === "hello") {
      const { started } = l as { started?: unknown };
      if (this.started !== undefined && started !== this.started) for (const m of [this.waiting, this.sent, this.over, this.told, this.ended]) m.clear();
      this.started = started;
      const now = new Map(((l as { pending?: Ev[] }).pending ?? []).map((e) => [text(e.request_id), e]));
      for (const [id, e] of this.waiting) {
        if (now.has(id)) continue;
        // Its answered line follows in the replay, and says who and what.
        this.waiting.delete(id);
        this.ended.set(id, e);
      }
      for (const [id, e] of now) {
        this.waiting.set(id, e);
        // It still waits, so the answer that was lost on the way never came.
        const s = this.sent.get(id);
        if (s?.state === "lost") this.sent.set(id, { ...s, state: "missed" });
      }
      return true;
    }
    if (l.op !== "event") return false;
    const e = (l as { event: Ev }).event;
    const id = text(e.request_id);
    if (e.kind === "permission" || e.kind === "question") {
      if (this.over.has(id)) return false;
      this.waiting.set(id, e);
      return true;
    }
    if (e.kind !== "answered" && e.kind !== "cancelled") return false;
    const ev = this.waiting.get(id) ?? this.ended.get(id), known = this.over.get(id);
    if (!ev && !known) return false;
    this.waiting.delete(id);
    this.ended.delete(id);
    const words = (ev && answerWords(ev, e.answer as Obj | undefined)) || known?.words || this.sent.get(id)?.words || "";
    this.over.set(id, { words, by: e.kind === "cancelled" ? "withdrawn" : e.by === "phone" ? "phone" : "mac", ...(ev?.kind === "permission" || known?.permission ? { permission: true } : {}) });
    this.sent.delete(id);
    return true;
  }

  sending(id: string, words: string): void {
    this.sent.set(id, { state: "sending", words });
  }

  /** The Mac took the answer. Its own line says so too, before or after. */
  delivered(id: string): void {
    this.end(id, { words: this.sent.get(id)?.words ?? "", by: "phone" });
  }

  private end(id: string, o: Over): void {
    const e = this.waiting.get(id);
    if (!e) return;
    this.over.set(id, e.kind === "permission" ? { ...o, permission: true } : o);
    this.waiting.delete(id);
    this.ended.set(id, e);
    this.sent.delete(id);
  }

  /** The answer failed: `lost` when nobody knows whether it ran. */
  failed(id: string, why: string, lost: boolean): void {
    if (!this.waiting.has(id)) return;
    const words = this.sent.get(id)?.words ?? "";
    // Someone was faster. The line that says who may still be on its way.
    if (/already answered/.test(why)) this.end(id, { words: "", by: "mac" });
    else this.sent.set(id, { state: lost ? "lost" : "failed", words, why });
  }

  /** The oldest that waits. */
  first(): [string, Ev] | null {
    for (const x of this.waiting) return x;
    return null;
  }
}

/** What to say at the top once an ask is over. */
export function overWords(name: string, o: Over): string {
  if (o.by === "withdrawn") return `${name}: Claude withdrew the ${o.permission ? "request" : "question"}`;
  if (o.by === "mac") return `${name} was answered on your Mac${o.words ? `: ${o.words}` : ""}`;
  return `${name}: ${!o.words ? "answered" : o.permission ? o.words : `answered ${o.words}`}`;
}

/** What the person chose on an ask, before it is sent. */
export type Draft = { picks: Record<string, string[]>; own: Record<string, string>; choice: number; reason: string };
export const blank = (): Draft => ({ picks: {}, own: {}, choice: -1, reason: "" });

/** Take or leave an option. One that takes a single answer drops the others,
 *  a typed one included. */
export function pick(d: Draft, q: { question: string; multi: boolean }, label: string): void {
  const had = d.picks[q.question] ?? [];
  if (q.multi) d.picks[q.question] = had.includes(label) ? had.filter((x) => x !== label) : [...had, label];
  else {
    d.picks[q.question] = [label];
    delete d.own[q.question];
  }
}

/** The answer as the relay takes it and in words, or null while something is
 *  still open. */
export function answerOf(ev: Ev, d: Draft): { response: Obj; words: string } | null {
  if (ev.kind === "permission") {
    const c = permissionChoices(ev)[d.choice];
    if (!c) return null;
    const response = c.deny ? denyResponse(d.reason) : c.response!;
    return { response, words: answerWords(ev, response) || c.label };
  }
  const picks: Record<string, string[]> = {};
  for (const q of questionsOf(ev)) {
    const own = (d.own[q.question] ?? "").trim();
    picks[q.question] = q.multi ? [...(d.picks[q.question] ?? []), ...(own ? [own] : [])] : own ? [own] : d.picks[q.question] ?? [];
  }
  const response = questionResponse(ev, picks);
  return response && { response, words: Object.values(picks).flat().join("; ") };
}
