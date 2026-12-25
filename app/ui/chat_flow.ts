// A chat pane's workflow, read from its feed (chat_model.ts's Chat) and the
// workspace's slice of views:frame: which phases the session entered (Plan,
// Build, Review, Ship), which one it is in now and the page the Sheet shows
// for it, what each feed entry means to our tools (a deep-plan gate refusal,
// a peer's message, a lookout review opened...), the plan's progress before
// it is rendered, and what a spike or a quick fix has done so far. A pure
// module: chat_rail.ts, chat_cards.ts and chat_phase.ts draw it, and
// chat_flow_probe.ts tests it.
import type { Chat, Item, Tool } from "./chat_model";

/** Lines an edit adds and takes out, as chat_model.ts's toolDiff counts
 *  them (shared lines at the start and end are context). Counted here so
 *  this module imports only types: Node runs it and its probe as written. */
export function editCounts(name: string, input: Record<string, unknown>): { add: number; del: number } {
  const split = (v: unknown) => (typeof v === "string" && v !== "" ? v.replace(/\r\n?/g, "\n").split("\n") : []);
  const pair = (o: unknown, n: unknown) => {
    const a = split(o), b = split(n);
    let head = 0;
    while (head < a.length && head < b.length && a[head] === b[head]) head++;
    let tail = 0;
    while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
    return { add: b.length - head - tail, del: a.length - head - tail };
  };
  if (name === "Edit") return pair(input.old_string, input.new_string);
  if (name === "MultiEdit" && Array.isArray(input.edits)) {
    let add = 0, del = 0;
    for (const e of input.edits) {
      const o = e && typeof e === "object" ? (e as Record<string, unknown>) : {};
      const d = pair(o.old_string, o.new_string);
      add += d.add;
      del += d.del;
    }
    return { add, del };
  }
  if (name === "Write") return { add: split(input.content).length, del: 0 };
  return { add: 0, del: 0 };
}

// ---- what one feed entry means ----

/** A feed entry as our workflow reads it. */
export type Meaning =
  /** The deep-plan gate refused a call: its plan ("" when the gate did not
   *  know it), its reason, and what the call touched. */
  | { kind: "gate"; slug: string; why: string; target: string; tool: string }
  /** bash-guard blocked a command. */
  | { kind: "guard"; reasons: string; command: string }
  /** Another Claude session's message, handed to this one. */
  | { kind: "peer"; from: string; text: string }
  /** The deep-plan skill started here. */
  | { kind: "dp-skill" }
  | { kind: "dp-note"; id: string; slug: string; text: string }
  | { kind: "dp-check"; slug: string; n: number }
  | { kind: "dp-render"; slug: string }
  | { kind: "dp-grade"; slug: string }
  | { kind: "dp-done"; slug: string; n: number }
  /** A lookout review opened ("" until its output names it). */
  | { kind: "lookout-open"; id: string }
  /** A chartroom chart made or given a version ("" until its output names it). */
  | { kind: "chart"; id: string; version: number }
  /** Claude read a chart (chartroom show or threads). */
  | { kind: "chart-read"; id: string }
  /** Claude answered in a chart's thread, or resolved or reopened it. */
  | { kind: "chart-reply"; id: string; thread: string; op: "reply" | "resolve" | "reopen"; text: string }
  /** A question for the Bosun, and its answer once the call returned. */
  | { kind: "bosun"; question: string; answer: string; waiting: boolean };

const str = (v: unknown): string => (typeof v === "string" ? v : "");

/** The opening deep-plan's gate writes on every refusal: a contract
 *  (deep-plan/hooks/decide.mjs, "the opening ... is a contract"). */
const GATE = /deep-plan gate \[([^\]]*)\]: ([^\n]*)/;
/** How Claude Code opens a tool result a PreToolUse hook refused. */
const HOOK_ERROR = /^PreToolUse:\w+ hook error:/;
/** bash-guard's block (bash-guard/hooks/guard_bash.sh). */
const GUARD = /Blocked by bash-guard: ([^\n]*)(?:\nCommand: ([^\n]*))?/;
/** What Claude Code writes before a peer's message. */
export const PEER_PREFIX = "Another Claude session sent a message:";

/** A word of a command line: quotes taken off, and whether any part of it
 *  was quoted (a quoted `>` is an argument, not a redirection), or an
 *  operator (`;`, `&&`, `||`, `|`, `&`, and a new line as `;`). */
/** `redir`: it starts with an unquoted `<` or `>` (after a file descriptor
 *  or `&`): a redirection, whatever its target's quotes. */
type Token = { w: string; quoted: boolean; op: boolean; redir?: boolean };

function shellTokens(line: string): Token[] {
  const out: Token[] = [];
  let cur = "";
  let has = false;
  let quoted = false;
  let redir = false;
  /** The last character taken was an unquoted < or >. */
  let arrow = false;
  let q: "" | "'" | '"' = "";
  const push = () => {
    if (has) out.push({ w: cur, quoted, op: false, ...(redir ? { redir } : {}) });
    cur = "";
    has = false;
    quoted = false;
    redir = false;
    arrow = false;
  };
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === q) q = "";
      else if (ch === "\\" && q === '"' && i + 1 < line.length) cur += line[++i];
      else cur += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      q = ch;
      has = true;
      quoted = true;
      arrow = false;
    } else if (ch === "\\" && line[i + 1] === "\n") {
      // A line continuation: the command goes on.
      i++;
    } else if (ch === "\\" && i + 1 < line.length) {
      cur += line[++i];
      has = true;
      quoted = true;
      arrow = false;
    } else if (ch === "#" && !has) {
      // A comment, to the end of the line.
      while (i + 1 < line.length && line[i + 1] !== "\n") i++;
    } else if ((ch === "(" || ch === "{") && !has) {
      // A subshell or a group opens: the command follows.
    } else if (ch === ")" || (ch === "}" && !has)) {
      // It closes: the command before it ends.
      push();
      out.push({ w: ";", quoted: false, op: true });
    } else if (ch === "<" || ch === ">") {
      // A redirection starts here, even inside a word ("text">/dev/null):
      // the word before it ends, unless it is a descriptor (2>) or &>.
      if (has && !(redir && arrow) && !(/^\d+$/.test(cur) && !quoted) && !(cur === "&" && !quoted)) push();
      cur += ch;
      has = true;
      redir = true;
      arrow = true;
    } else if (ch === "&" && (arrow || line[i + 1] === ">")) {
      // A redirection (2>&1, &>), not a separator.
      cur += ch;
      has = true;
      if (!arrow) redir = true;
    } else if (ch === "\n") {
      // A new line ends a command, as `;` does.
      push();
      out.push({ w: ";", quoted: false, op: true });
    } else if (/\s/.test(ch)) {
      push();
    } else if (ch === ";" || ch === "|" || ch === "&") {
      push();
      let op = ch;
      if ((ch === "&" || ch === "|") && line[i + 1] === ch) op += line[++i];
      out.push({ w: op, quoted: false, op: true });
    } else {
      cur += ch;
      has = true;
      arrow = false;
    }
  }
  push();
  return out;
}

/** A command line's words, quotes taken off; `;`, `&&`, `||` and `|` are
 *  words of their own. Enough for the commands we look for, not a shell. */
export function shellWords(line: string): string[] {
  return shellTokens(line).map((t) => t.w);
}

/** Each simple command of a line, as its words: `a && b | c` is three. */
function commands(line: string): string[][] {
  const out: string[][] = [[]];
  const toks = shellTokens(line);
  for (let i = 0; i < toks.length; i++) {
    const { w, op, redir } = toks[i];
    if (op) out.push([]);
    // Redirections are not the command's words: `2>&1`, `>out`, `> out`,
    // `>"$LOG"`, a heredoc's `<<'EOF'`. A bare one takes the next word.
    else if (redir) {
      if (/^(\d*|&)?(>>?|<<?)&?$/.test(w)) i++;
    } else out[out.length - 1].push(w);
  }
  return out.filter((c) => c.length);
}

/** A command's program and its words after it, past any env, path or
 *  `node .../x.mjs` in front: ["deep-plan", "note", ...]. */
function program(words: string[]): string[] {
  let i = 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i])) i++;
  if (words[i] === "env") {
    i++;
    while (i < words.length && (words[i].startsWith("-") || /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i]))) i++;
  }
  if (words[i] === "node" && words[i + 1]) i++;
  const rest = words.slice(i);
  if (!rest.length) return rest;
  const base = rest[0].split("/").pop()!.replace(/\.(mjs|js|sh)$/, "");
  return [base === "deep_plan" ? "deep-plan" : base, ...rest.slice(1)];
}

/** Positional words (not flags, nor a flag's value) after the verb. */
function positional(args: string[], valued: string[] = []): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      if (valued.includes(a) && !a.includes("=")) i++;
      continue;
    }
    out.push(a);
  }
  return out;
}

/** The words of a chartroom verb, as its CLI reads them: flags dropped
 *  (and a valued one's value) until a bare "--", every word after it kept. */
function chartWords(args: string[]): string[] {
  const valued = ["--purpose", "--id", "--note", "--decision", "--version", "--timeout"];
  const out: string[] = [];
  let all = false;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (all) out.push(a);
    else if (a === "--") all = true;
    else if (valued.includes(a)) i++;
    else if (!a.startsWith("--")) out.push(a);
  }
  return out;
}

function flagValue(args: string[], name: string): string {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === name) return args[i + 1] ?? "";
    if (args[i].startsWith(name + "=")) return args[i].slice(name.length + 1);
  }
  return "";
}

/** What a Bash call means, from its command and what it printed. */
function bashMeaning(t: Tool): Meaning | null {
  const out = t.result?.text ?? "";
  for (const words of commands(str(t.input.command))) {
    const [prog, verb, ...args] = program(words);
    if (prog === "deep-plan") {
      // `note close <id>` files nothing.
      if (verb === "note" && args[0] !== "close") {
        const m = /noted (n[0-9a-f]+) on ([^\s]+)/.exec(out);
        return { kind: "dp-note", id: m?.[1] ?? "", slug: m?.[2] ?? flagValue(args, "--plan"), text: positional(args, ["--plan", "--inc"]).join(" ") };
      }
      if (verb === "check" && args[0] === "run") {
        const [slug, n] = positional(args.slice(1));
        if (slug) return { kind: "dp-check", slug, n: Number(n) || 0 };
      }
      if (verb === "render") {
        const m = /rendered ([a-z0-9][a-z0-9-]*):/.exec(out);
        return { kind: "dp-render", slug: m?.[1] ?? "" };
      }
      if (verb === "grade" && args[0]) return { kind: "dp-grade", slug: args[0] };
      if (verb === "done" && args[0]) return { kind: "dp-done", slug: args[0], n: Number(args[1]) || 0 };
    }
    if (prog === "lookout" && verb === "open") {
      const m = /^lookout ([A-Za-z0-9._-]+): /m.exec(out);
      const plan = flagValue(args, "--plan");
      const inc = flagValue(args, "--inc");
      return { kind: "lookout-open", id: m?.[1] || flagValue(args, "--id") || (plan && inc ? `${plan}-inc${inc}` : "") };
    }
    if (prog === "chartroom" && (verb === "new" || verb === "add")) {
      const made = /^made ([A-Za-z0-9._-]+) \(/m.exec(out);
      const added = /^([A-Za-z0-9._-]+) v(\d+): /m.exec(out);
      const id = made?.[1] ?? added?.[1] ?? (verb === "add" ? args[0] ?? "" : "");
      return { kind: "chart", id, version: added ? Number(added[2]) : 0 };
    }
    if (prog === "chartroom" && (verb === "reply" || verb === "resolve" || verb === "reopen")) {
      // As chartroom.mjs parses them: flags until "--", then words.
      const w = chartWords(args);
      const done = /^([a-z0-9][a-z0-9-]*) (t\d+): (?:replied|resolved|reopened)$/m.exec(out);
      const id = done?.[1] ?? w[0] ?? "";
      const thread = done?.[2] ?? w[1] ?? "";
      if (id && /^t\d+$/.test(thread)) return { kind: "chart-reply", id, thread, op: verb, text: w.slice(2).join(" ") };
    }
    if (prog === "chartroom" && (verb === "show" || verb === "threads")) {
      const id = chartWords(args)[0] ?? "";
      if (/^[a-z0-9][a-z0-9-]{0,63}$/.test(id)) return { kind: "chart-read", id };
    }
    if (prog === "seamux" && verb === "bosun" && args[0] === "ask") {
      const question = positional(args.slice(1), ["--from", "--timeout", "--id"]).join(" ");
      // Its own lines on stderr (crew-core bosun/mod.rs: queued, no answer
      // yet) come with the answer in the result: they are not the answer.
      let answer = out.replace(/^bosun ask [A-Za-z0-9._-]+: (?:queued|no answer yet)[^\n]*\n?/gm, "").trim();
      // --json prints {"id", "answer"}: the answer is its field.
      if (args.includes("--json") && answer.startsWith("{")) {
        try {
          const j = JSON.parse(answer) as { answer?: unknown };
          if (typeof j.answer === "string") answer = j.answer.trim();
        } catch {
          // Not the JSON it promised: shown as it came.
        }
      }
      return { kind: "bosun", question, answer: t.result && !t.result.error ? answer : "", waiting: !t.result && !t.ended };
    }
  }
  return null;
}

/** A peer's message: its sender and its words, from a note. `origin` wins
 *  when the model carries it (a later model field); else the prefix. */
export function peerOf(it: Item): { from: string; text: string } | null {
  if (it.k !== "note") return null;
  const origin = str((it as { origin?: unknown }).origin);
  const text = it.text.trim();
  if (origin !== "peer" && !text.startsWith(PEER_PREFIX)) return null;
  const tag = /<(agent-message|cross-session-message)\b([^>]*)>([\s\S]*?)(?:<\/\1>|$)/.exec(text);
  const attr = (name: string) => (tag ? (new RegExp(`${name}="([^"]*)"`).exec(tag[2])?.[1] ?? "") : "");
  const from = attr("from-name") || attr("from") || "another session";
  const body = tag ? tag[3] : text.startsWith(PEER_PREFIX) ? text.slice(PEER_PREFIX.length) : text;
  return { from, text: body.trim() };
}

/** What one feed entry means to our workflow, or null. */
export function classify(it: Item): Meaning | null {
  if (it.k === "note") {
    const p = peerOf(it);
    return p ? { kind: "peer", ...p } : null;
  }
  if (it.k !== "tool") return null;
  const refused = it.hook && it.hook.decision !== "allow" && it.hook.decision !== "approve";
  if (refused || it.result?.error) {
    // Only a hook's words: its reason, or a result Claude Code wrote for a
    // hook's refusal. A failed command's own output could print a gate line.
    const out = it.result?.text ?? "";
    const words = `${it.hook && !it.hook.by ? it.hook.reason : ""}\n${HOOK_ERROR.test(out) ? out : ""}`;
    const g = GATE.exec(words);
    if (g) {
      const target = str(it.input.file_path) || str(it.input.notebook_path) || str(it.input.command).split("\n")[0];
      return { kind: "gate", slug: g[1] === "?" ? "" : g[1], why: g[2].trim(), target, tool: it.name };
    }
    const b = GUARD.exec(words);
    if (b) return { kind: "guard", reasons: b[1].trim(), command: (b[2] ?? str(it.input.command)).trim() };
    // Refused, or failed: none of the meanings below happened, but for a
    // check run, which exits non-zero when a check fails: its card shows them.
    const m = !refused && it.name === "Bash" ? bashMeaning(it) : null;
    return m?.kind === "dp-check" ? m : null;
  }
  if (it.name === "Skill" && /^(deep-plan:)?deep-plan$/.test(str(it.input.skill) || str(it.input.command))) return { kind: "dp-skill" };
  if (it.name === "Bash") return bashMeaning(it);
  return null;
}

/** The sentence chat_refs (chat_turns_app.rs chart_refs) writes for an
 *  @-referenced chart, read back from a sent message: a contract with that
 *  Rust string, pinned in the turns probe. */
const CHART_REF = /^Chart ([a-z0-9][a-z0-9-]{0,63}) \((?:.*)\): read it with `chartroom show \1` and its comments with `chartroom threads \1`\.$/gm;

/** The chart ids a sent message named through the @ menu, in order, once each. */
export function chartRefIds(text: string): string[] {
  const out: string[] = [];
  for (const m of text.matchAll(CHART_REF)) if (!out.includes(m[1])) out.push(m[1]);
  return out;
}

/** For each chart the feed mentions (Claude made, changed or read it, or
 *  the person named it with @), the key of its newest mention: only that
 *  one draws the full card, the earlier ones a line. */
export function newestCharts(items: Item[]): Map<string, string> {
  const out = new Map<string, string>();
  for (const it of walk(items)) {
    if (it.k === "user") {
      for (const id of chartRefIds(it.text)) out.set(id, it.key);
      continue;
    }
    // A call still running draws no card yet, and one that failed none at
    // all: the one before stays full.
    if (it.k !== "tool" || !it.result || it.result.error) continue;
    const m = classify(it);
    if ((m?.kind === "chart" || m?.kind === "chart-read") && m.id) out.set(m.id, it.key);
  }
  return out;
}

/** Every entry, subagents' own steps included, in feed order. */
function walk(items: Item[]): Item[] {
  return items.flatMap((i) => (i.k === "tool" ? [i, ...walk(i.children)] : [i]));
}

// ---- the phases ----

export type Phase = "plan" | "build" | "review" | "ship";
export const PHASES: Phase[] = ["plan", "build", "review", "ship"];

/** The workspace's slice of views:frame (views.rs PlanBrief, ReviewBrief,
 *  PrBrief), plus the plan's lane and family role when they are known. */
export type WsView = {
  plan: { slug: string; phase: string; n: number; open: boolean; done: number; total: number } | null;
  reviews: { id: string; open: number; addressed: number; since: number }[];
  pr: { n: string; state: string; ci: string } | null;
  lane?: string;
  family?: "parent" | "child" | "";
};

/** Where the Sheet's page tab goes for the phase: a plugin's page, or one of
 *  the surfaces the app draws (chat_phase.ts). */
export type Target =
  | { kind: "page"; path: string }
  | { kind: "draft" }
  | { kind: "ship" }
  | { kind: "spike" }
  | { kind: "quick" };

export type Flow = {
  /** spike: read-only so far (no rail); quick: edits without a plan; plan:
   *  deep-plan is in it; none: nothing yet. */
  kind: "none" | "spike" | "quick" | "plan";
  /** The phases entered, in rail order. Empty: no rail. */
  entered: Phase[];
  now: Phase | null;
  target: Target | null;
  /** Short words beside the rail: "bug", "family parent", "no plan". */
  tags: string[];
};

const EDITS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);

/** Whether a path is inside `cwd` (relative paths are). */
function inside(p: string, cwd: string): boolean {
  if (!p) return false;
  if (!p.startsWith("/")) return true;
  const d = cwd.replace(/\/+$/, "");
  return !!d && (p === d || p.startsWith(d + "/"));
}

/** A call that went through: it has a result, not an error, and no hook
 *  refused it. */
function went(t: Tool): boolean {
  return !!t.result && !t.result.error && !(t.hook && t.hook.decision !== "allow" && t.hook.decision !== "approve");
}

/** An edit to a file in the session's folder that went through. */
function repoEdit(t: Tool, cwd: string): boolean {
  return EDITS.has(t.name) && went(t) && inside(str(t.input.file_path) || str(t.input.notebook_path), cwd);
}

/** The newest review with findings not yet closed. */
function liveReview(ws: WsView): WsView["reviews"][number] | null {
  return [...ws.reviews].filter((r) => r.open + r.addressed > 0).sort((a, b) => b.since - a.since)[0] ?? null;
}

/** The session's workflow now. `seen` holds the phases entered earlier (a
 *  review closed since, say): the rail keeps them, and this adds to it. */
export function flowOf(c: Chat, ws: WsView, seen: Set<Phase> = new Set()): Flow {
  const all = walk(c.items);
  const tools = all.filter((i): i is Tool => i.k === "tool");
  const meanings = tools.map(classify);
  const planning = meanings.some((m) => m?.kind === "dp-skill" || m?.kind === "dp-render");
  const edited = tools.some((t) => repoEdit(t, c.cwd));
  const plan = ws.plan && ws.plan.phase !== "closed" ? ws.plan : null;
  // A plan closed with no PR: past its draft, its page shows how it ended.
  const closed = ws.plan && ws.plan.phase === "closed" ? ws.plan : null;
  const review = liveReview(ws);
  const pr = ws.pr && ws.pr.n && ws.pr.state !== "closed" ? ws.pr : null;
  const kind: Flow["kind"] = plan || planning ? "plan" : edited ? "quick" : tools.length || all.some((i) => i.k === "text") ? "spike" : "none";
  const tags: string[] = [];
  if (kind === "plan" && ws.lane === "bug") tags.push("bug");
  if (kind === "plan" && ws.family) tags.push(`family ${ws.family}`);
  if (kind === "quick") tags.push("no plan");
  if (kind === "none" || kind === "spike") return { kind, entered: [], now: null, target: kind === "spike" ? { kind: "spike" } : null, tags };

  // Which phase is current, and the page it shows.
  let now: Phase;
  let target: Target;
  const delivered = !!plan && (plan.phase === "delivery" || plan.phase === "done");
  // A review with findings open comes first, even on a delivered plan (the
  // delivery review); a plan not known yet drafts only while nothing else is.
  if (kind === "plan" && !plan && !closed && !review && !pr) {
    now = "plan";
    target = { kind: "draft" };
  } else if (plan && plan.phase === "review") {
    now = "plan";
    target = { kind: "page", path: `/plan/${plan.slug}.review.html` };
  } else if (review) {
    now = "review";
    target = { kind: "page", path: `/review/${review.id}` };
  } else if (delivered || (pr && (!plan || !plan.open))) {
    now = "ship";
    target = { kind: "ship" };
  } else {
    now = "build";
    const p = plan ?? closed;
    target = p ? { kind: "page", path: `/plan/${p.slug}` } : { kind: "quick" };
  }
  const on = new Set<Phase>(seen);
  on.add(now);
  if (kind === "plan") on.add("plan");
  if ((plan && plan.phase !== "review") || closed) on.add("build");
  if (kind === "quick") on.add("build");
  if (review) on.add("review");
  if (pr || delivered) on.add("ship");
  // A quick fix never shows Plan; a plan in review has not built yet.
  if (kind === "quick") on.delete("plan");
  return { kind, entered: PHASES.filter((p) => on.has(p)), now, target, tags };
}


/** The page a rail step opens when the person clicks it: the phase's page
 *  as it stands now, or null when that phase has none yet. */
export function targetFor(p: Phase, f: Flow, ws: WsView): Target | null {
  const plan = ws.plan && ws.plan.phase !== "closed" ? ws.plan : null;
  if (p === f.now) return f.target;
  if (p === "plan") return plan ? { kind: "page", path: `/plan/${plan.slug}${plan.phase === "review" ? ".review.html" : ""}` } : f.kind === "plan" ? { kind: "draft" } : null;
  if (p === "build") return plan ? { kind: "page", path: `/plan/${plan.slug}` } : f.kind === "quick" ? { kind: "quick" } : null;
  if (p === "review") {
    const r = liveReview(ws) ?? [...ws.reviews].sort((a, b) => b.since - a.since)[0];
    return r ? { kind: "page", path: `/review/${r.id}` } : null;
  }
  return f.entered.includes("ship") ? { kind: "ship" } : null;
}

/** The rail's words after its steps: where the phase stands, then tags. */
export function railNote(f: Flow, ws: WsView, d: Draft | null): string {
  const parts: string[] = [];
  const plan = ws.plan;
  const review = liveReview(ws);
  if (f.now === "plan" && !plan && d?.started) {
    const tick = (b: boolean) => (b ? " ✓" : "");
    const answered = d.forks.filter((x) => x.answered).length;
    parts.push(`Challenge${tick(!!d.challenge?.answered)}`, `Survey${tick(d.reads > 0)}`);
    if (d.scouts.started) parts.push(`Scouts ${d.scouts.done}/${d.scouts.started}`);
    if (d.forks.length) parts.push(`Forks ${answered}/${d.forks.length}`);
  } else if (f.now === "plan" && plan?.phase === "review") parts.push("alignment check");
  else if (f.now === "build" && plan && plan.total) parts.push(`inc ${plan.n} of ${plan.total}${plan.open ? "" : " next"}`);
  else if (f.now === "review" && review) {
    const bits = [review.open ? `${review.open} open` : "", review.addressed ? `${review.addressed} to close` : ""].filter(Boolean);
    parts.push(bits.join(", "));
  } else if (f.now === "ship" && ws.pr?.n) parts.push(`PR #${ws.pr.n}${ws.pr.ci ? ` · CI ${ws.pr.ci}` : ""}`);
  return [...parts.filter(Boolean), ...f.tags].join(" · ");
}

/** The phases a rail keeps across frames: what it showed, plus now's. */
export function remember(seen: Set<Phase>, f: Flow): Set<Phase> {
  return new Set([...seen, ...f.entered]);
}

/** Whether two targets name the same page. */
export function sameTarget(a: Target | null, b: Target | null): boolean {
  if (!a || !b) return a === b;
  return a.kind === b.kind && (a.kind !== "page" || a.path === (b as { path: string }).path);
}

// ---- the plan before render ----

export type Fork = { question: string; header: string; answer: string; answered: boolean };

export type Draft = {
  started: boolean;
  /** The first question after the skill started: the challenge. */
  challenge: Fork | null;
  /** Files read and searches run since. */
  reads: number;
  scouts: { started: number; done: number };
  /** The questions asked after the challenge. */
  forks: Fork[];
  rendered: string;
};

/** What an AskUserQuestion call asked, and the answer its result gave. */
function forkOf(t: Tool): Fork {
  const qs = Array.isArray(t.input.questions) ? (t.input.questions as Record<string, unknown>[]) : [];
  const q = qs[0] ?? {};
  const out = t.result?.text ?? "";
  // Claude Code's answer reads: ... "question"="answer" ...
  const m = /"([^"]*)"="([^"]*)"/.exec(out);
  return { question: str(q.question), header: str(q.header), answer: m ? m[2] : out.trim(), answered: !!t.result && !t.result.error };
}

/** The plan's progress from the chat's own events, since the deep-plan skill
 *  started: deep-plan keeps no state before render. */
export function draftOf(c: Chat): Draft {
  const d: Draft = { started: false, challenge: null, reads: 0, scouts: { started: 0, done: 0 }, forks: [], rendered: "" };
  for (const it of walk(c.items)) {
    if (it.k !== "tool") continue;
    const m = classify(it);
    if (m?.kind === "dp-skill") {
      d.started = true;
      continue;
    }
    if (!d.started) continue;
    if (m?.kind === "dp-render" && m.slug) d.rendered = m.slug;
    if (it.name === "Read" || it.name === "Grep" || it.name === "Glob") d.reads++;
    else if (it.name === "Agent" || it.name === "Task") {
      d.scouts.started++;
      const st = it.task?.status ?? "";
      if (st === "completed" || (!it.task && went(it))) d.scouts.done++;
    } else if (it.name === "AskUserQuestion") {
      const f = forkOf(it);
      if (!d.challenge) d.challenge = f;
      else d.forks.push(f);
    }
  }
  return d;
}

// ---- spike and quick fix ----

export type Spike = { answer: string; reads: string[]; scratch: string[]; ran: number };

/** A path as the person reads it: relative to the session's folder. */
export function shortPath(p: string, cwd: string): string {
  const d = cwd.replace(/\/+$/, "");
  return d && p.startsWith(d + "/") ? p.slice(d.length + 1) : p;
}

/** What a read-only session found so far: its last reply, the files it read,
 *  the scratch files it wrote outside the repo, and how many commands ran. */
export function spikeOf(c: Chat): Spike {
  const all = walk(c.items);
  const reads: string[] = [];
  const scratch: string[] = [];
  let ran = 0;
  let answer = "";
  for (const it of all) {
    if (it.k === "text" && it.done && it.text.trim()) answer = it.text.trim();
    if (it.k !== "tool" || !went(it)) continue;
    const p = str(it.input.file_path);
    if (it.name === "Read" && p && !reads.includes(shortPath(p, c.cwd))) reads.push(shortPath(p, c.cwd));
    if (it.name === "Write" && p && !inside(p, c.cwd) && !scratch.includes(p)) scratch.push(p);
    if (it.name === "Bash") ran++;
  }
  return { answer, reads, scratch, ran };
}

export type Quick = { changed: { path: string; add: number; del: number }[]; ran: { command: string; ok: boolean; running: boolean }[] };

/** What a quick fix did: the files it changed, with lines added and taken
 *  out, and the commands it ran, the last `max`. */
export function quickOf(c: Chat, max = 6): Quick {
  const changed = new Map<string, { path: string; add: number; del: number }>();
  const ran: Quick["ran"] = [];
  for (const it of walk(c.items)) {
    if (it.k !== "tool") continue;
    if (repoEdit(it, c.cwd)) {
      const p = shortPath(str(it.input.file_path) || str(it.input.notebook_path), c.cwd);
      const d = editCounts(it.name, it.input);
      const row = changed.get(p) ?? { path: p, add: 0, del: 0 };
      row.add += d.add;
      row.del += d.del;
      changed.set(p, row);
    } else if (it.name === "Bash" && !(it.hook && it.hook.decision !== "allow" && it.hook.decision !== "approve")) {
      ran.push({ command: str(it.input.command).split("\n")[0], ok: !!it.result && !it.result.error, running: !it.result && !it.ended });
    }
  }
  return { changed: [...changed.values()], ran: ran.slice(-max) };
}
