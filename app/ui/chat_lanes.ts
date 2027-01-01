// The chat's lanes block: the agents one assistant message started, one row
// (lane) per agent with a state ring, its label, a track of typed marks and
// its elapsed time, and its last action under it. A row opens in place to the
// agent's transcript. While any agent runs, the block's border is a wavy
// line in the workspace's colour, drifting as the Working wave does; a
// finished block folds to a summary line with small tracks. The state is
// chat_lanes_model.ts; the chat view (chat.ts) places the block and hands it
// its own item drawing for the transcripts.
import { invoke } from "./chat_transport";
import type { Chat, Item, Tool } from "./chat_model";
import { toolSummary } from "./chat_model";
import { everyShown, isWindowHidden, onActivity } from "./seen";
import {
  elapsed, isWorkflow, lanesOf, runningWorkflows, took,
  type Block, type Lane, type LanesEntry, type Mark, type Step,
} from "./chat_lanes_model";
import "./chat_lanes.css";

const SVG = "http://www.w3.org/2000/svg";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function node<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>, cls?: string): SVGElementTagNameMap[K] {
  const n = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  if (cls) n.setAttribute("class", cls);
  return n;
}

function svg(w: number, h: number, cls: string): SVGSVGElement {
  const s = node("svg", { viewBox: `0 0 ${w} ${h}`, width: w, height: h, "aria-hidden": "true" }, cls);
  return s;
}

/** A lane's state ring, as the /run page's mark() draws it: hollow while it
 *  runs, dashed while queued, filled once it ended. */
function ring(state: Lane["state"]): HTMLElement {
  const box = el("span", `lane-ring ${state}`);
  const s = svg(12, 12, "");
  s.append(node("circle", { cx: 6, cy: 6, r: 4.2 }, "lane-ring-c"));
  if (state === "running" || state === "needs") box.append(el("i", "lane-ring-halo"));
  box.prepend(s);
  return box;
}

/** One mark's shape, centred at x, on a track `h` high. */
function shape(m: Mark, x: number, h: number): SVGGElement {
  const y = h / 2;
  const g = node("g", {}, `lm ${m.milestone ? `ms-${m.milestone}` : m.kind} s-${m.state}`);
  const t = node("title", {});
  t.textContent = m.milestone === "start" || m.milestone === "done" || m.milestone === "failed" || m.milestone === "needs"
    ? m.text
    : `${m.name}${m.text ? ` ${m.text}` : ""}${m.state === "bad" ? " (failed)" : ""}`;
  g.append(t);
  const add = (n: SVGElement) => g.append(n);
  switch (m.milestone ?? m.kind) {
    case "start":
      add(node("path", { d: `M${x - 2.5} ${y - 4.5}L${x + 2.5} ${y}L${x - 2.5} ${y + 4.5}` }, "lm-stroke"));
      break;
    case "done":
      add(node("circle", { cx: x, cy: y, r: 5.2 }, "lm-fill"));
      add(node("path", { d: `M${x - 2.4} ${y}l1.7 1.8 3-3.4` }, "lm-cut"));
      break;
    case "failed":
      add(node("circle", { cx: x, cy: y, r: 5.2 }, "lm-fill"));
      add(node("path", { d: `M${x - 2} ${y - 2}l4 4M${x + 2} ${y - 2}l-4 4` }, "lm-cut"));
      break;
    case "needs":
      add(node("circle", { cx: x, cy: y, r: 4.6 }, "lm-stroke"));
      add(node("circle", { cx: x, cy: y, r: 1.7 }, "lm-fill lm-pulse"));
      break;
    case "tests":
      add(node("path", { d: `M${x - 4} ${y - 4.5}h8M${x - 4} ${y + 4.5}h8M${x - 3} ${y - 4.5}L${x + 3} ${y + 4.5}M${x + 3} ${y - 4.5}L${x - 3} ${y + 4.5}` }, "lm-stroke"));
      break;
    case "edit":
      // The first edit, a milestone: a larger diamond.
      if (m.milestone) add(node("path", { d: `M${x} ${y - 5.5}L${x + 5.5} ${y}L${x} ${y + 5.5}L${x - 5.5} ${y}Z` }, "lm-fill"));
      else add(node("path", { d: `M${x} ${y - 3.6}L${x + 3.6} ${y}L${x} ${y + 3.6}L${x - 3.6} ${y}Z` }, "lm-fill"));
      break;
    case "read":
      add(node("rect", { x: x - 2.5, y: y - 2.5, width: 5, height: 5, rx: 1 }, "lm-fill"));
      break;
    case "run":
      add(node("path", { d: `M${x - 2.2} ${y - 3}L${x + 2.8} ${y}L${x - 2.2} ${y + 3}Z` }, "lm-fill"));
      break;
    case "spawn":
      add(node("rect", { x: x - 3.2, y: y - 1.6, width: 4.6, height: 4.6, rx: 1 }, "lm-stroke"));
      add(node("rect", { x: x - 1.4, y: y - 3.2, width: 4.6, height: 4.6, rx: 1 }, "lm-stroke"));
      break;
    case "web":
      add(node("circle", { cx: x, cy: y, r: 3 }, "lm-stroke"));
      add(node("path", { d: `M${x - 3} ${y}h6` }, "lm-stroke"));
      break;
    case "ask":
      add(node("circle", { cx: x, cy: y, r: 3 }, "lm-fill"));
      break;
    default:
      add(node("circle", { cx: x, cy: y, r: m.kind === "tick" ? 1.6 : 2.2 }, "lm-fill"));
  }
  return g;
}

/** Each mark's room on a track. */
const STEP = 13;
const TRACK_H = 16;
/** The most marks a track draws: more than its widest box shows. */
const TRACK_MAX = 60;
/** How often a running Workflow's steps are read from disk. */
const RUN_POLL_MS = 2000;
const ENDED_LANE = new Set<Lane["state"]>(["done", "failed", "stopped"]);

/** A lane's track: a faint line with its marks, newest at the right; the
 *  track's box clips the oldest when they do not fit. */
function track(l: Lane, mini = false): SVGSVGElement {
  // The box shows only the newest few; a long agent's hundreds of calls
  // would only be clipped.
  const marks = l.marks.slice(mini ? -8 : -TRACK_MAX);
  const step = mini ? 7 : STEP;
  const h = mini ? 10 : TRACK_H;
  const w = Math.max(step, marks.length * step);
  const s = svg(w, h, mini ? "lane-track-s mini" : "lane-track-s");
  s.append(node("line", { x1: 0, y1: h / 2, x2: w, y2: h / 2 }, "lane-base"));
  marks.forEach((m, i) => {
    const g = shape(m, step / 2 + i * step, h);
    if (mini) g.setAttribute("transform", `translate(${step / 2 + i * step} ${h / 2}) scale(0.55) translate(${-(step / 2 + i * step)} ${-h / 2})`);
    s.append(g);
  });
  return s;
}

/** What the chat view lends the lanes: its own item drawing, for a lane's
 *  transcript, and how to open an agent beside the chat. */
export type LanesHost = {
  item(it: Item): HTMLElement;
  update(was: HTMLElement, it: Item): HTMLElement;
  /** Opens the agent's live transcript beside the chat, or null when it has
   *  none (chat_turns' agentTab). */
  opener(t: Tool): (() => void) | null;
  /** Something grew or shrank: keep the feed at its end if it was. */
  resized(): void;
};

type RowSlots = {
  el: HTMLElement;
  main: HTMLButtonElement;
  ring: HTMLElement;
  label: HTMLElement;
  type: HTMLElement;
  track: HTMLElement;
  took: HTMLElement;
  last: HTMLElement;
  body: HTMLElement | null;
  kids: Map<string, HTMLElement>;
  tab: HTMLButtonElement | null;
  sig: string;
  bodySig: string;
};

type BlockSlots = {
  el: HTMLElement;
  head: HTMLButtonElement;
  count: HTMLElement;
  said: HTMLElement;
  span: HTMLElement;
  all: HTMLButtonElement;
  rows: HTMLElement;
  mini: HTMLElement;
  lanes: Map<string, RowSlots>;
  phases: Map<string, HTMLElement>;
  block: Block | null;
  entry: LanesEntry;
  sig: string;
};

/** The chat's lanes blocks, kept by key so a redraw patches what changed. */
export class LanesView {
  private blocks = new Map<string, BlockSlots>();
  /** Rows the person opened, and finished blocks they opened again. */
  private openRows = new Set<string>();
  private openBlocks = new Set<string>();
  /** Finished blocks the person folded while they ran. */
  private shutBlocks = new Set<string>();
  /** A Workflow agent's steps, by agent id, once read (the app's chat_run). */
  steps = new Map<string, Step[]>();
  /** Workflow agents whose transcript could not be read. */
  private unread = new Set<string>();
  /** Workflow calls read from disk: polled every RUN_POLL_MS while their
   *  run goes and their block is on screen. Once a run is over it owes one
   *  read after its end, made the next time its block is on screen or one
   *  of its rows opens; `final` holds the runs that had it. */
  private polls = new Map<string, number>();
  private final = new Set<string>();
  private reading = new Set<string>();
  private seen = new Set<Element>();
  private sight = new IntersectionObserver((es) => {
    for (const e of es) {
      if (e.isIntersecting) this.seen.add(e.target);
      else this.seen.delete(e.target);
      // WebKit spends as much on motion nobody can see (chat_lanes.css).
      e.target.classList.toggle("unseen", !e.isIntersecting);
    }
    // Its times stood still while it was away.
    this.tick();
    for (const b of this.blocks.values()) this.pollRuns(b);
  });
  private stopTick: (() => void) | null = null;
  private c: Chat | null = null;

  constructor(private host: LanesHost) {
    onActivity(() => {
      for (const b of this.blocks.values()) this.pollRuns(b);
    });
  }

  /** The block for a lanes entry, drawn or patched to the chat's state. */
  sync(entry: LanesEntry, c: Chat): HTMLElement {
    this.c = c;
    let b = this.blocks.get(entry.key);
    if (!b) {
      b = this.blank(entry);
      this.blocks.set(entry.key, b);
    }
    b.entry = entry;
    this.draw(b, Date.now());
    this.tickOn();
    this.pollRuns(b);
    return b.el;
  }

  /** Start, keep or stop reading each Workflow call's run from disk. */
  private pollRuns(b: BlockSlots): void {
    if (!b.block) return;
    const live = new Set(runningWorkflows(b.block).map((t) => t.key));
    const shown = this.seen.has(b.el) && !this.folded(b) && !isWindowHidden();
    for (const t of b.entry.tools) {
      if (!isWorkflow(t)) continue;
      const polling = this.polls.get(t.key);
      if (live.has(t.key) && shown) {
        if (polling === undefined) {
          void this.readRun(t, b.entry.key);
          this.polls.set(t.key, window.setInterval(() => void this.readRun(t, b.entry.key), RUN_POLL_MS));
        }
      } else if (polling !== undefined) {
        window.clearInterval(polling);
        this.polls.delete(t.key);
      }
      // The run is over: its last steps, once, when it can be seen.
      if (!live.has(t.key) && shown && !this.final.has(t.key)) void this.readRun(t, b.entry.key, true);
    }
  }

  /** One read of a Workflow call's run: its agents' steps, by agent id. */
  private async readRun(t: Tool, block: string, ended = false): Promise<void> {
    const c = this.c;
    if (!c?.session || this.reading.has(t.key)) return;
    const task = Object.entries(c.tasks).find(([, use]) => use === t.id)?.[0] ?? "";
    const name = t.task?.workflowName ?? "";
    if (!task && !name) return;
    this.reading.add(t.key);
    const ids = (t.task?.workflow?.agents ?? []).map((a) => a.id).filter(Boolean);
    try {
      const v = await invoke<{ run: string | null; agents: { id: string; steps: Step[] | null }[] }>("chat_run", { session: c.session, task, name: name || null });
      // No run on disk matches (yet): its agents' steps cannot be read.
      if (!v.run) for (const id of ids) if (!this.steps.has(id)) this.unread.add(id);
      for (const a of v.run ? v.agents : []) {
        if (Array.isArray(a.steps)) {
          this.steps.set(a.id, a.steps);
          this.unread.delete(a.id);
        } else if (!this.steps.has(a.id)) this.unread.add(a.id);
      }
    } catch {
      for (const id of ids) if (!this.steps.has(id)) this.unread.add(id);
    } finally {
      this.reading.delete(t.key);
    }
    // The read after the run ended happens once, whether it worked or not.
    if (ended) this.final.add(t.key);
    const b = this.blocks.get(block);
    if (b) {
      this.draw(b, Date.now());
      this.host.resized();
    }
  }

  /** Forget blocks no longer in the feed (a /clear, a new chat). */
  keep(keys: Set<string>): void {
    for (const k of [...this.blocks.keys()]) if (!keys.has(k)) this.forget(k);
    if (![...this.blocks.values()].some((b) => b.block && !b.block.finished)) this.tickOff();
    // A /clear or a new chat: what was read of its runs goes with it.
    if (!this.blocks.size) {
      this.steps.clear();
      this.unread.clear();
      this.final.clear();
    }
  }

  /** After the feed is drawn: forget blocks that left it (a refused call
   *  split one, a turn redrawn without it), and what was open in them.
   *  Returns the keys kept. */
  prune(): Set<string> {
    for (const [k, b] of this.blocks) if (!b.el.isConnected) this.forget(k);
    return new Set(this.blocks.keys());
  }

  private forget(k: string): void {
    const b = this.blocks.get(k);
    for (const r of b?.lanes.keys() ?? []) this.openRows.delete(r);
    for (const t of b?.entry.tools ?? []) {
      const p = this.polls.get(t.key);
      if (p !== undefined) window.clearInterval(p);
      this.polls.delete(t.key);
    }
    if (b) {
      this.sight.unobserve(b.el);
      this.seen.delete(b.el);
    }
    this.openBlocks.delete(k);
    this.shutBlocks.delete(k);
    this.blocks.delete(k);
  }

  private waiting(): Set<string> {
    const w = new Set<string>();
    for (const e of this.c?.pending.values() ?? []) if (typeof e.tool_use_id === "string" && e.tool_use_id) w.add(e.tool_use_id);
    return w;
  }

  private blank(entry: LanesEntry): BlockSlots {
    const blockEl = el("section", "lanes");
    blockEl.setAttribute("aria-label", "Agents");
    const head = el("button", "lanes-hd");
    head.type = "button";
    const chev = svg(10, 10, "lanes-chev");
    chev.append(node("path", { d: "M3 1.5L7 5L3 8.5" }));
    const count = el("span", "lanes-n");
    const said = el("span", "lanes-said");
    const mini = el("span", "lanes-mini");
    const span = el("span", "lanes-span");
    head.append(chev, count, said, mini, span);
    const all = el("button", "lanes-all", "Open all as tabs");
    all.type = "button";
    all.title = "Open every agent's live transcript beside the chat";
    const bar = el("div", "lanes-bar");
    bar.append(head, all);
    const rows = el("div", "lanes-rows");
    // The live border: a wave along each straight edge (the corners are a
    // plain rounded ring, chat_lanes.css).
    const waves = ["t", "r", "b", "l"].map((side) => {
      const w = el("span", `lanes-wave ${side}`);
      w.setAttribute("aria-hidden", "true");
      return w;
    });
    blockEl.append(...waves, bar, rows);
    const b: BlockSlots = { el: blockEl, head, count, said, span, all, rows, mini, lanes: new Map(), phases: new Map(), block: null, entry, sig: "" };
    this.sight.observe(blockEl);
    head.addEventListener("click", () => {
      const k = b.entry.key;
      if (this.folded(b)) {
        this.openBlocks.add(k);
        this.shutBlocks.delete(k);
      } else {
        this.openBlocks.delete(k);
        this.shutBlocks.add(k);
      }
      this.draw(b, Date.now());
      this.pollRuns(b);
      this.host.resized();
    });
    all.addEventListener("click", () => {
      for (const l of b.block?.lanes ?? []) if (!l.agentId) this.host.opener(l.tool)?.();
    });
    return b;
  }

  /** Whether a block shows only its summary line: once finished, until the
   *  person opens it; or when they folded it. */
  private folded(b: BlockSlots): boolean {
    const k = b.entry.key;
    if (this.shutBlocks.has(k)) return true;
    return !!b.block?.finished && !this.openBlocks.has(k);
  }

  private draw(b: BlockSlots, now: number): void {
    const block = lanesOf(b.entry.tools, now, { summarize: toolSummary, steps: this.steps, waiting: this.waiting() });
    b.block = block;
    const folded = this.folded(b);
    const live = !block.finished;
    b.el.classList.toggle("live", live);
    b.el.classList.toggle("folded", folded);
    b.el.classList.toggle("needs", block.counts.needs > 0);
    b.head.setAttribute("aria-expanded", String(!folded));
    const n = block.lanes.length;
    const countText = `${n} agent${n === 1 ? "" : "s"}`;
    if (b.count.textContent !== countText) b.count.textContent = countText;
    const said = block.summary.split(" · ").slice(-1)[0] ?? "";
    if (b.said.textContent !== said) b.said.textContent = said;
    this.drawSpan(b, now);
    const openers = block.lanes.filter((l) => !l.agentId && this.host.opener(l.tool)).length;
    b.all.hidden = folded || openers < 2;
    b.head.title = block.summary;

    // The folded line's small tracks.
    b.mini.hidden = !folded;
    if (folded) {
      const sig = block.lanes.map((l) => `${l.state}:${l.marks.map((m) => m.key + m.state).join(",")}`).join("|");
      if (b.mini.dataset.sig !== sig) {
        b.mini.dataset.sig = sig;
        b.mini.replaceChildren(...block.lanes.slice(0, 6).map((l) => track(l, true)));
      }
    }
    b.rows.hidden = folded;
    if (folded) return;

    // Rows, with a phase heading before each Workflow phase's first.
    const want: HTMLElement[] = [];
    const seen = new Set<string>();
    let phase = "";
    for (const l of block.lanes) {
      // A heading per Workflow call and phase: two runs in one message
      // each keep their own.
      const pk = `${l.tool.key}:${l.phase}`;
      if (l.phase && pk !== phase) {
        phase = pk;
        const title = l.tool.task?.workflow?.phases.find((x) => x.index === l.phase)?.title || `Phase ${l.phase}`;
        const mine = block.lanes.filter((x) => x.tool === l.tool && x.phase === l.phase);
        let h = b.phases.get(pk);
        if (!h) {
          h = el("div", "lanes-ph");
          b.phases.set(pk, h);
        }
        const text = `${title} ${mine.filter((x) => x.state === "done").length}/${mine.length}`;
        if (h.textContent !== text) h.textContent = text;
        want.push(h);
      }
      seen.add(l.key);
      let r = b.lanes.get(l.key);
      if (!r) {
        r = this.row(l.key);
        b.lanes.set(l.key, r);
      }
      this.drawRow(r, l, now);
      want.push(r.el);
    }
    for (const k of [...b.lanes.keys()]) if (!seen.has(k)) b.lanes.delete(k);
    sync(b.rows, want);
  }

  private drawSpan(b: BlockSlots, now: number): void {
    const block = b.block;
    if (!block) return;
    const text = block.start === null || (block.finished && block.end === null) ? "" : took((block.end ?? now) - block.start);
    if (b.span.textContent !== text) b.span.textContent = text;
  }

  private row(key: string): RowSlots {
    const r = el("div", "lane");
    const main = el("button", "lane-main");
    main.type = "button";
    const ringBox = el("span", "lane-st");
    const label = el("span", "lane-label");
    const type = el("span", "lane-type");
    const tr = el("span", "lane-track");
    const tk = el("span", "lane-took");
    main.append(ringBox, label, type, tr, tk);
    const last = el("div", "lane-last");
    r.append(main, last);
    const slots: RowSlots = { el: r, main, ring: ringBox, label, type, track: tr, took: tk, last, body: null, kids: new Map(), tab: null, sig: "", bodySig: "" };
    main.addEventListener("click", () => {
      if (this.openRows.has(key)) this.openRows.delete(key);
      else this.openRows.add(key);
      const b = [...this.blocks.values()].find((x) => x.lanes.get(key) === slots);
      if (b) this.draw(b, Date.now());
      this.host.resized();
    });
    return slots;
  }

  private drawRow(r: RowSlots, l: Lane, now: number): void {
    const open = this.openRows.has(l.key);
    r.el.className = `lane ${l.state}${open ? " open" : ""}`;
    r.main.setAttribute("aria-expanded", String(open));
    const sig = `${l.state}\n${l.label}\n${l.type}\n${l.last}\n${l.marks.map((m) => `${m.key}:${m.state}:${m.milestone ?? ""}`).join(",")}`;
    if (sig !== r.sig) {
      r.sig = sig;
      r.ring.replaceChildren(ring(l.state));
      r.label.textContent = l.label;
      r.label.title = l.label;
      // Empty, not hidden: the cell keeps its grid column.
      r.type.textContent = l.type;
      r.track.replaceChildren(track(l));
      // A Workflow agent's track sits on its phase's band: one tint per
      // phase, so agents of a phase line up and the next phase reads apart.
      r.track.className = l.phase ? `lane-track band p${(l.phase - 1) % 4}` : "lane-track";
      const phaseTitle = l.phase ? l.tool.task?.workflow?.phases.find((p) => p.index === l.phase)?.title || `Phase ${l.phase}` : "";
      if (phaseTitle) r.track.title = `Phase ${l.phase}: ${phaseTitle}`;
      else r.track.removeAttribute("title");
      r.last.textContent = l.last;
      r.last.title = l.last;
      r.main.setAttribute("aria-label", `${l.label}: ${l.state === "needs" ? "waits on you" : l.state}${l.last ? `, ${l.last}` : ""}`);
    }
    const t = elapsed(l, now);
    if (r.took.textContent !== t) r.took.textContent = t;
    if (open) this.drawBody(r, l);
    else if (r.body) {
      r.body.remove();
      r.body = null;
      r.kids.clear();
      r.tab = null;
      r.bodySig = "";
    }
  }

  /** An open row's transcript: a subagent's own items as the chat draws
   *  them; a Workflow agent's read steps, or what the stream said. */
  private drawBody(r: RowSlots, l: Lane): void {
    if (!r.body) {
      r.body = el("div", "lane-body");
      r.el.append(r.body);
    }
    const want: HTMLElement[] = [];
    const open = l.agentId ? null : this.host.opener(l.tool);
    if (open) {
      if (!r.tab) {
        const tab = el("button", "lane-tab", "Open as tab");
        tab.type = "button";
        tab.title = "Open the agent's live transcript beside the chat";
        tab.addEventListener("click", () => this.host.opener(l.tool)?.());
        r.tab = tab;
      }
      want.push(r.tab);
    } else r.tab = null;
    if (!l.agentId) {
      const kids = l.tool.children;
      const keys = new Set(kids.map((k) => k.key));
      for (const k of [...r.kids.keys()]) if (!keys.has(k)) r.kids.delete(k);
      for (const it of kids) {
        const was = r.kids.get(it.key);
        const n = was ? this.host.update(was, it) : this.host.item(it);
        r.kids.set(it.key, n);
        want.push(n);
      }
      const summary = l.tool.task?.summary ?? "";
      if (summary && !kids.some((k) => k.k === "text")) want.push(el("p", "lane-said", summary));
      if (!kids.length && !summary) want.push(el("p", "lane-quiet", l.state === "running" ? "Nothing yet" : "No steps"));
    } else {
      // A run over before it was seen: read it once, now that it is opened.
      if (ENDED_LANE.has(l.state) && !this.final.has(l.tool.key)) {
        const b = [...this.blocks.values()].find((x) => x.entry.tools.includes(l.tool));
        if (b && b.block && !runningWorkflows(b.block).includes(l.tool)) void this.readRun(l.tool, b.entry.key, true);
      }
      const steps = this.steps.get(l.agentId);
      const gone = !steps && this.unread.has(l.agentId);
      const sig = steps ? `${steps.length}:${steps.at(-1)?.done ?? ""}` : `s:${l.last}:${gone}`;
      if (sig !== r.bodySig || !r.kids.has("steps")) {
        r.bodySig = sig;
        const box = el("div", "lane-steps");
        if (steps) {
          for (const s of steps) {
            if (s.kind === "tool") {
              const row = el("div", `lane-step${s.error ? " bad" : ""}`);
              row.append(el("span", "lane-step-n", s.name ?? "tool"), el("code", "lane-step-a", s.summary ?? ""));
              box.append(row);
            } else if (s.text) box.append(el("p", "lane-step-t", s.text));
          }
        } else {
          if (l.last) box.append(el("p", "lane-quiet", l.last));
          box.append(el("p", "lane-quiet", l.state === "running" || l.state === "queued" ? "Waiting for its first step" : gone ? "Steps unavailable" : "Reading its steps…"));
        }
        r.kids.set("steps", box);
      }
      want.push(r.kids.get("steps")!);
    }
    sync(r.body, want);
  }

  /** While a block runs, its elapsed times count each second. */
  private tickOn(): void {
    if (this.stopTick || ![...this.blocks.values()].some((b) => b.block && !b.block.finished)) return;
    this.stopTick = everyShown(() => {
      if (!this.tick()) this.tickOff();
    }, 1000);
  }

  /** The times of the running blocks in view, as of now. Whether any block runs. */
  private tick(): boolean {
    const now = Date.now();
    let live = false;
    for (const b of this.blocks.values()) {
      if (!b.block || b.block.finished) continue;
      // Live even out of view, or detached for a redraw: the timer keeps going.
      live = true;
      if (!b.el.isConnected || !this.seen.has(b.el)) continue;
      // Times only: the model is redrawn on the next event.
      const fresh = lanesOf(b.entry.tools, now, { summarize: toolSummary, steps: this.steps, waiting: this.waiting() });
      b.block = fresh;
      this.drawSpan(b, now);
      for (const l of fresh.lanes) {
        const r = b.lanes.get(l.key);
        if (!r) continue;
        const t = elapsed(l, now);
        if (r.took.textContent !== t) r.took.textContent = t;
      }
    }
    return live;
  }

  private tickOff(): void {
    this.stopTick?.();
    this.stopTick = null;
  }
}

/** Make `parent`'s children exactly `want`, in order, moving only what moved. */
function sync(parent: HTMLElement, want: HTMLElement[]): void {
  const keep = new Set<Node>(want);
  for (const n of [...parent.childNodes]) if (!keep.has(n)) n.remove();
  let at: ChildNode | null = parent.firstChild;
  for (const n of want) {
    if (n === at) {
      at = at.nextSibling;
      continue;
    }
    parent.insertBefore(n, at);
  }
}
