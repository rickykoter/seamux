// Chat search with no DOM: each feed entry as text to search (chat_search.ts
// draws the bar and paints the hits). It reads the chat's entries, not the
// drawn feed, because a closed fold's body is never drawn (chat.ts fold):
// most of a turn's tool output and thinking would be out of reach. A hit
// names its entry and the turn fold it sits in, for the view to open.
//
// Matching follows deep-plan's find bar (deep-plan/lib/surface.mjs): match
// case, whole word, regular expression, and an fzf-style fuzzy match ranked
// by score. A pure module, which Node runs as TypeScript.
import type { FeedUnit, Item, Question, Tool, Ev } from "./chat_model";

/** The words chat_model.ts gives entries, passed in so this module stays
 *  free of runtime imports (Node runs it alone): the view and the probe
 *  pass chat_model's own. */
export type Fmt = {
  toolSummary: (name: string, input: Record<string, unknown>) => string;
  endText: (status: string, reason: string, result: string, code?: number) => string;
  noteText: (text: string) => string;
  questionsOf: (ev: Ev) => Question[];
  isInFlight: (t: Tool) => boolean;
};

/** What kind of entry a hit is in: the search types' scopes. */
export type DocKind = "you" | "claude" | "thinking" | "tool" | "shell" | "bosun" | "card" | "note" | "end" | "hooks" | "compact";

/** One searchable entry. `target` is the key of the node a jump lands on:
 *  the entry's own, or for a subagent's step, the subagent's card. `act`
 *  is the turn whose activity fold holds it ("" when outside a fold). */
export type Doc = {
  key: string;
  target: string;
  act: string;
  turn: string;
  /** The turn's number, counted from 1 (0 outside a turn). */
  turnNo: number;
  kind: DocKind;
  /** The tool's name, for a tool call ("" otherwise). */
  tool: string;
  /** Short words for where it is: "You", "Claude", "Bash · npm test". */
  label: string;
  text: string;
  /** Whether it is an error: a failed tool, a refusal, a non-zero exit, a bad end. */
  error: boolean;
  /** A tool call still at work (chat_model.ts isInFlight). */
  running?: boolean;
  /** Files a tool call read or wrote (file_path, notebook_path, path). */
  files: string[];
};

export type Opts = { c: boolean; w: boolean; r: boolean; z: boolean };
export const NO_OPTS: Opts = { c: false, w: false, r: false, z: false };

/** A match: its entry, the matched spans in the entry's text, a score (fuzzy
 *  only), and `n`: how many copies of the matched text start before it in
 *  the entry, overlapping ones and ones the pattern skipped (a whole-word
 *  miss) included, so the view finds this one among the drawn text's
 *  copies the way nthIndex counts them. */
export type Hit = { doc: Doc; spans: [number, number][]; score: number; n: number };

export type Result = { hits: Hit[]; error: string; capped: boolean };

/** Most hits a search returns, and most characters of one entry it reads. */
export const HIT_CAP = 2000;
export const TEXT_CAP = 50_000;
/** Most hits fuzzy ranks and keeps. */
export const FUZZY_CAP = 200;

const str = (v: unknown): string => (typeof v === "string" ? v : v === undefined || v === null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v));

/** A tool's input as lines of text: each string value, the rest as JSON. */
function inputText(input: Record<string, unknown>): string {
  const out: string[] = [];
  for (const v of Object.values(input)) {
    const s = str(v);
    if (s) out.push(s);
  }
  return out.join("\n");
}

const FILE_KEYS = ["file_path", "notebook_path", "path"];

function filesOf(t: Tool): string[] {
  const out: string[] = [];
  for (const k of FILE_KEYS) {
    const v = t.input[k];
    if (typeof v === "string" && v) out.push(v);
  }
  return out;
}

const cap = (s: string): string => (s.length > TEXT_CAP ? s.slice(0, TEXT_CAP) : s);

function toolDoc(f: Fmt, t: Tool, base: Omit<Doc, "key" | "target" | "kind" | "tool" | "label" | "text" | "error" | "files">, target: string): Doc {
  const sum = f.toolSummary(t.name, t.input);
  // The summary is drawn from the input, so the input alone is searched:
  // a command counts once.
  const parts = [t.name, inputText(t.input)];
  if (t.task?.description) parts.push(t.task.description);
  if (t.task?.summary) parts.push(t.task.summary);
  if (t.hook?.reason) parts.push(t.hook.reason);
  if (t.result?.text) parts.push(t.result.text);
  const error = !!t.result?.error || t.task?.status === "failed" || (!!t.hook && t.hook.decision !== "allow" && t.hook.decision !== "approve");
  return {
    ...base, key: t.key, target, kind: "tool", tool: t.name,
    label: sum ? `${t.name} · ${sum.split("\n")[0].slice(0, 60)}` : t.name,
    text: cap(parts.filter(Boolean).join("\n")), error, running: f.isInFlight(t), files: filesOf(t),
  };
}

/** One entry's doc, or null for what holds nothing to search (a seam, a
 *  raw line, an extension's entry). */
function docOf(f: Fmt, it: Item, base: Omit<Doc, "key" | "target" | "kind" | "tool" | "label" | "text" | "error" | "files">): Doc | null {
  const mk = (kind: DocKind, label: string, text: string, error = false): Doc =>
    ({ ...base, key: it.key, target: it.key, kind, tool: "", label, text: cap(text), error, files: [] });
  switch (it.k) {
    case "user": return mk("you", "You", it.text);
    case "text": return mk("claude", "Claude", it.text);
    case "thinking": return it.text.trim() ? mk("thinking", "Thinking", it.text) : null;
    case "tool": return toolDoc(f, it, base, it.key);
    case "hooks": return it.chips.length ? mk("hooks", "Hooks", it.chips.map((c) => `${c.name} ${c.event} ${c.outcome}`).join("\n")) : null;
    case "note": return mk("note", "Note", f.noteText(it.text));
    case "compact": return mk("compact", "Compacted", `Compacted${it.trigger === "auto" ? " automatically" : ""}`);
    case "card": {
      const ev = it.ev;
      const qs = f.questionsOf(ev);
      if (qs.length) return mk("card", "Question", qs.map((q) => [q.question, ...q.options.map((o) => `${o.label} ${o.description}`)].join("\n")).join("\n"));
      const tool = str(ev.tool ?? ev.tool_name);
      const input = (ev.input && typeof ev.input === "object" ? ev.input : {}) as Record<string, unknown>;
      return mk("card", tool ? `Permission · ${tool}` : "Permission", [tool, f.toolSummary(tool, input), inputText(input), str(ev.description)].filter(Boolean).join("\n"));
    }
    case "end": return mk("end", "Turn ended", f.endText(it.status, it.reason, it.result, it.code ?? 0), true);
    case "shell": {
      const bad = it.state === "lost" || (it.code !== null && it.code !== 0);
      return { ...mk("shell", `Shell · ${it.cmd.split("\n")[0].slice(0, 60)}`, `${it.cmd}\n${it.out}`, bad) };
    }
    // A /btw side question: what the card shows, question first.
    case "aside":
      return mk("bosun", `Bosun · ${it.question.split("\n")[0].slice(0, 60)}`, [it.question, it.answer, it.why, ...it.sources.map((s) => s.label || s.ref)].filter(Boolean).join("\n"), it.state === "failed");
    default: return null;
  }
}

/** A subagent's own steps, searched under its card: a jump lands on the card. */
function childDocs(f: Fmt, t: Tool, base: Omit<Doc, "key" | "target" | "kind" | "tool" | "label" | "text" | "error" | "files">, target: string, out: Doc[]): void {
  for (const ch of t.children) {
    if (ch.k === "tool") {
      out.push(toolDoc(f, ch, base, target));
      childDocs(f, ch, base, target, out);
    } else {
      const d = docOf(f, ch, base);
      if (d) out.push({ ...d, target });
    }
  }
}

/** Every searchable entry in the feed's turns, in feed order. */
export function docsOf(units: FeedUnit[], f: Fmt): Doc[] {
  const out: Doc[] = [];
  let turnNo = 0;
  const push = (it: Item, turn: string, no: number, act: string) => {
    const base = { act, turn, turnNo: no };
    const d = docOf(f, it, base);
    if (d) out.push(d);
    if (it.k === "tool" && it.children.length) childDocs(f, it, base, it.key, out);
  };
  for (const u of units) {
    if (u.k !== "turn") {
      push(u, "", 0, "");
      continue;
    }
    turnNo++;
    if (u.user) push(u.user, u.key, turnNo, "");
    // Feed order: the body up to the fold's place, the fold, then the rest.
    // A promoted card ("out") is its tool call again: the fold has it.
    const inBody = (b: (typeof u.body)[number]): b is Item => b.k !== "out";
    for (const it of u.body.slice(0, u.activityAt).filter(inBody)) push(it, u.key, turnNo, "");
    for (const it of u.activity) push(it, u.key, turnNo, u.key);
    for (const it of u.body.slice(u.activityAt).filter(inBody)) push(it, u.key, turnNo, "");
  }
  return out;
}

export function escRe(s: string): string {
  return s.replace(/[.*+?^()|[\]{}\\$]/g, "\\$&");
}

/** fzf-style, after deep-plan's find bar: a subsequence match tightened
 *  from its end, scored for consecutive runs and word starts; a match
 *  spread too thin is no match. `T` and `tok` are already case-folded. */
export function fuzzyTok(T: string, tok: string): { sc: number; pos: number[] } | null {
  const m = tok.length;
  if (!m) return null;
  let best: { sc: number; pos: number[] } | null = null;
  let tries = 0;
  for (let i = T.indexOf(tok[0]); i >= 0 && tries < 40; i = T.indexOf(tok[0], i + 1), tries++) {
    let j = i, k = 0, end = -1;
    while (j < T.length && k < m) {
      if (T[j] === tok[k]) { k++; end = j; }
      j++;
    }
    if (k < m) break;
    const pos: number[] = new Array(m);
    k = m - 1;
    for (j = end; j >= i && k >= 0; j--) if (T[j] === tok[k]) pos[k--] = j;
    const span = end - pos[0] + 1;
    if (span > m * 2 + 2) continue;
    let sc = m * 10 - (span - m) * 3;
    for (let q = 0; q < m; q++) {
      const p = pos[q];
      if (p === 0 || /[^a-z0-9]/i.test(T[p - 1])) sc += q === 0 ? 10 : 5;
      if (q && pos[q - 1] === p - 1) sc += 6;
    }
    if (!best || sc > best.sc) best = { sc, pos };
  }
  return best;
}

/** Positions as [start, end) runs. */
export function spansOf(pos: number[]): [number, number][] {
  const out: [number, number][] = [];
  let s = pos[0], e = pos[0] + 1;
  for (let i = 1; i < pos.length; i++) {
    if (pos[i] === e) e++;
    else { out.push([s, e]); s = pos[i]; e = pos[i] + 1; }
  }
  out.push([s, e]);
  return out;
}

/** Search `docs` for `q`. An empty query finds nothing; a bad regular
 *  expression gives its error and no hits. */
/** Each doc's case-folded text, kept while the doc lives (the view keeps
 *  its docs until the chat draws again, so typing reuses them). */
const LOW = new WeakMap<Doc, string>();
function low(doc: Doc): string {
  let t = LOW.get(doc);
  if (t === undefined) LOW.set(doc, (t = doc.text.toLowerCase()));
  return t;
}

export function search(docs: Doc[], q: string, o: Opts): Result {
  if (!q) return { hits: [], error: "", capped: false };
  if (o.z) return fuzzy(docs, q, o);
  let src = o.r ? q : escRe(q);
  if (o.w) src = `\\b(?:${src})\\b`;
  let re: RegExp;
  try {
    re = new RegExp(src, "gm" + (o.c ? "" : "i"));
  } catch (e) {
    return { hits: [], error: String((e as Error).message || e), capped: false };
  }
  const hits: Hit[] = [];
  let capped = false;
  for (const doc of docs) {
    re.lastIndex = 0;
    // Per matched text: the copies counted so far and where the last began.
    const seen = new Map<string, { n: number; at: number }>();
    const H = o.c ? doc.text : low(doc);
    let m: RegExpExecArray | null;
    while ((m = re.exec(doc.text))) {
      if (!m[0].length) { re.lastIndex++; continue; }
      if (hits.length >= HIT_CAP) { capped = true; break; }
      const said = o.c ? m[0] : m[0].toLowerCase();
      const c = seen.get(said) ?? { n: 0, at: -1 };
      // Count every copy that starts before this match, as nthIndex would.
      for (let at = H.indexOf(said, c.at + 1); at >= 0 && at < m.index; at = H.indexOf(said, at + 1)) {
        c.n++;
        c.at = at;
      }
      hits.push({ doc, spans: [[m.index, m.index + m[0].length]], score: 0, n: c.n });
      c.n++;
      c.at = m.index;
      seen.set(said, c);
    }
    if (capped) break;
  }
  return { hits, error: "", capped };
}

function fuzzy(docs: Doc[], q: string, o: Opts): Result {
  const toks = (o.c ? q : q.toLowerCase()).split(/\s+/).filter(Boolean);
  const hits: Hit[] = [];
  if (!toks.length) return { hits, error: "", capped: false };
  docs.forEach((doc, i) => {
    const T = o.c ? doc.text : low(doc);
    let total = 0;
    let spans: [number, number][] = [];
    for (const tok of toks) {
      const r = fuzzyTok(T, tok);
      if (!r) return;
      total += r.sc;
      spans = spans.concat(spansOf(r.pos));
    }
    // What the person and Claude said ranks above the steps in between.
    if (doc.kind === "you" || doc.kind === "claude") total += 8;
    total -= Math.min(10, doc.text.length / 200);
    spans.sort((a, z) => a[0] - z[0]);
    hits.push({ doc, spans, score: total * 1e6 - i, n: 0 });
  });
  hits.sort((a, z) => z.score - a.score);
  return { hits: hits.slice(0, FUZZY_CAP), error: "", capped: hits.length > FUZZY_CAP };
}

// ---- search types: chips and query prefixes ----

/** A search type: what a query's prefix or a chip narrows it to. */
export type Scope = "you" | "claude" | "thinking" | "tool" | "bash" | "file" | "web" | "shell" | "bosun" | "error";

/** The chips on the bar's second line, in order, and the prefix each writes. */
export const CHIPS = [
  { id: "all", label: "All", prefix: "" },
  { id: "you", label: "You", prefix: "you:" },
  { id: "claude", label: "Claude", prefix: "claude:" },
  { id: "thinking", label: "Thinking", prefix: "thinking:" },
  { id: "tools", label: "Tools", prefix: "tool:" },
  { id: "shell", label: "Shell", prefix: "shell:" },
  { id: "bosun", label: "Bosun", prefix: "bosun:" },
  { id: "errors", label: "Errors", prefix: "is:error" },
] as const;
export type ChipId = (typeof CHIPS)[number]["id"];

/** Each prefix's scope; tool: and file: take an argument after the colon. */
const PREFIXES: Record<string, Scope> = {
  "you:": "you", "claude:": "claude", "thinking:": "thinking", "tool:": "tool", "bash:": "bash",
  "file:": "file", "web:": "web", "shell:": "shell", "bosun:": "bosun", "is:error": "error",
};
const CHIP_OF: Record<Scope, ChipId> = {
  you: "you", claude: "claude", thinking: "thinking", tool: "tools", bash: "tools", file: "tools", web: "tools", shell: "shell", bosun: "bosun", error: "errors",
};
const WEB_TOOLS = new Set(["WebFetch", "WebSearch"]);

/** A query read for its prefix: the scope, the argument written after
 *  tool: or file:, the words left to search, and the prefix as typed. */
export type Parsed = { scope: Scope | null; arg: string; rest: string; head: string };

export function parseQuery(q: string): Parsed {
  const m = /^\s*(you:|claude:|thinking:|tool:|bash:|file:|web:|shell:|bosun:|is:error)(\S*)(?:\s+|$)/i.exec(q);
  if (!m) return { scope: null, arg: "", rest: q, head: "" };
  const p = m[1].toLowerCase();
  const scope = PREFIXES[p];
  // Only tool: and file: take an argument; on the others it is the query.
  const takes = scope === "tool" || scope === "file";
  const rest = takes ? q.slice(m[0].length) : (m[2] + (m[0].length < q.length ? " " + q.slice(m[0].length) : "")).trim();
  return { scope, arg: takes ? m[2] : "", rest: takes ? rest : rest, head: takes ? m[1] + m[2] : m[1] };
}

/** The chip a query lights: All without a prefix. */
export function chipOf(q: string): ChipId {
  const p = parseQuery(q);
  return p.scope ? CHIP_OF[p.scope] : "all";
}

/** The query with chip `id`'s prefix in place of the one it had (All
 *  takes it away); the words after it stay. */
export function withChip(q: string, id: ChipId): string {
  const p = parseQuery(q);
  const rest = p.scope ? p.rest : q.trim();
  const prefix = CHIPS.find((c) => c.id === id)?.prefix ?? "";
  return prefix ? (rest ? `${prefix} ${rest}` : `${prefix} `) : rest;
}

/** Whether `d` is in a scope (with tool:'s or file:'s argument). */
export function inScope(d: Doc, scope: Scope | null, arg = ""): boolean {
  const a = arg.toLowerCase();
  switch (scope) {
    case null: return true;
    case "you": return d.kind === "you";
    case "claude": return d.kind === "claude";
    case "thinking": return d.kind === "thinking";
    case "tool": return d.kind === "tool" && (!a || d.tool.toLowerCase() === a);
    case "bash": return d.kind === "tool" && d.tool === "Bash";
    case "web": return d.kind === "tool" && WEB_TOOLS.has(d.tool);
    case "file": return d.kind === "tool" && d.files.some((f) => f.toLowerCase().includes(a));
    case "shell": return d.kind === "shell";
    case "bosun": return d.kind === "bosun";
    case "error": return d.error;
  }
}

/** The bar's search: a prefix narrows the entries, the rest is matched in
 *  them. A prefix with nothing after it lists its whole scope: each entry
 *  once, with file:'s path marked. */
export function find(docs: Doc[], q: string, o: Opts): Result {
  const p = parseQuery(q);
  if (!p.scope) return search(docs, q, o);
  const scoped = docs.filter((d) => inScope(d, p.scope, p.arg));
  if (p.rest.trim()) return search(scoped, p.rest.trim(), o);
  const hits: Hit[] = [];
  for (const d of scoped.slice(0, HIT_CAP)) {
    let span: [number, number] = [0, 0];
    if (p.scope === "file" && p.arg) {
      const at = d.text.toLowerCase().indexOf(p.arg.toLowerCase());
      if (at >= 0) span = [at, at + p.arg.length];
    }
    hits.push({ doc: d, spans: [span], score: 0, n: 0 });
  }
  return { hits, error: "", capped: scoped.length > HIT_CAP };
}

/** Which hit of `hits` stands for `was` after a search ran again: the same
 *  entry and start, else the first one after it in feed order (fuzzy: the
 *  same entry), else -1. */
export function keepCurrent(was: Hit | null, hits: Hit[], order: Map<string, number>): number {
  if (!was || !hits.length) return -1;
  const at = hits.findIndex((h) => h.doc.key === was.doc.key && h.spans[0][0] === was.spans[0][0]);
  if (at >= 0) return at;
  const same = hits.findIndex((h) => h.doc.key === was.doc.key);
  if (same >= 0) return same;
  const pos = order.get(was.doc.key) ?? -1;
  const next = hits.findIndex((h) => (order.get(h.doc.key) ?? -1) > pos);
  return next >= 0 ? next : hits.length - 1;
}

/** The count's words: "3 of 12", "2000+" past the cap, "No results", "invalid". */
export function countText(r: Result, cur: number, q: string): string {
  if (!q) return "";
  if (r.error) return "invalid";
  if (!r.hits.length) return "No results";
  return `${cur + 1} of ${r.hits.length}${r.capped ? "+" : ""}`;
}

/** A results-list row: where the hit is, and a snippet around it with the
 *  matched parts as `mark` runs. */
export function snippet(h: Hit, before = 40, after = 60): { where: string; parts: { t: string; mark: boolean }[] } {
  const t = h.doc.text;
  const first = h.spans[0], last = h.spans[h.spans.length - 1];
  const a = Math.max(0, first[0] - before), z = Math.min(t.length, last[1] + after);
  const parts: { t: string; mark: boolean }[] = [];
  const where = h.doc.turnNo ? `Turn ${h.doc.turnNo} · ${h.doc.label}` : h.doc.label;
  // A listed entry (a prefix alone): its opening words, nothing marked.
  if (first[1] === first[0] && h.spans.length === 1) {
    const head = t.replace(/\s+/g, " ").trim();
    return { where, parts: [{ t: head.length > 100 ? head.slice(0, 100) + "…" : head, mark: false }] };
  }
  const flat = (s: string) => s.replace(/\s+/g, " ");
  if (a > 0) parts.push({ t: "…", mark: false });
  let at = a;
  for (const [s, e] of h.spans) {
    if (s < at || e > z) continue;
    if (s > at) parts.push({ t: flat(t.slice(at, s)), mark: false });
    parts.push({ t: flat(t.slice(s, e)), mark: true });
    at = e;
  }
  parts.push({ t: flat(t.slice(at, z)) + (z < t.length ? "…" : ""), mark: false });
  return { where, parts };
}

/** Where the `n`-th copy of `needle` sits in `hay` (case-folded unless
 *  `c`), or -1 when there are not that many; the view looks for a hit's
 *  text in the entry as drawn this way. */
export function nthIndex(hay: string, needle: string, n: number, c: boolean): number {
  if (!needle) return -1;
  const H = c ? hay : hay.toLowerCase(), N = c ? needle : needle.toLowerCase();
  let at = -1;
  for (let i = 0; i <= n; i++) {
    at = H.indexOf(N, at + 1);
    if (at < 0) return -1;
  }
  return at;
}

/** The find options from storage, whatever was kept there. */
export function readOpts(raw: string | null): Opts {
  try {
    const o = JSON.parse(raw ?? "null");
    if (o && typeof o === "object") return { c: !!o.c, w: !!o.w, r: !!o.r, z: !!o.z };
  } catch {
    // A bad value starts over.
  }
  return { ...NO_OPTS };
}

/** Flip option `k`: regex and whole word turn fuzzy off, fuzzy turns them off. */
export function toggleOpt(o: Opts, k: keyof Opts): Opts {
  const n = { ...o, [k]: !o[k] };
  if (k === "z" && n.z) { n.r = false; n.w = false; }
  if ((k === "r" || k === "w") && n[k]) n.z = false;
  return n;
}
