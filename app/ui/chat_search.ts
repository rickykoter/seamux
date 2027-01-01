// A chat pane's find bar (⌘F): a strip docked under the phase rail that
// searches every entry of the chat, folded ones included, through
// chat_search_model.ts. A jump opens the folds a hit sits in (the view's
// own toggles, so they stay open), scrolls it a third of the way down the
// feed, and paints it with the CSS Highlight API; where the drawn text does
// not hold the hit word for word, or the API is missing, the entry is
// outlined instead. Ticks on the feed's right edge show where every hit is.
//
// Keys, in the bar: Enter / ⇧Enter (and ⌘G / ⇧⌘G anywhere in the chat)
// step, ↑ ↓ step while the results list shows, ⌥C ⌥W ⌥R ⌥Z toggle the
// options, Esc closes and gives focus back.
import { endText, noteText, isInFlight, questionsOf, toolSummary, type FeedUnit } from "./chat_model";
import {
  chipOf, countText, docsOf, find, keepCurrent, nthIndex, readOpts, snippet, toggleOpt, withChip, CHIPS,
  type ChipId, type Doc, type Hit, type Opts, type Result,
} from "./chat_search_model";
import "./chat_search.css";

/** What the bar needs from the chat view (chat.ts ChatView). */
export interface SearchHost {
  /** The view's element: ⌘F and ⌘G are heard here. */
  readonly el: HTMLElement;
  /** The scrolling feed. */
  readonly feed: HTMLElement;
  /** The feed's turns, grouped as drawn, and their search docs: one copy
   *  shared with the waypoints, built again only after the chat draws. */
  docs(): Searchable;
  /** The drawn node of entry `key`, when it is on the page. */
  nodeOf(key: string): HTMLElement | null;
  /** Where a doc sits as drawn now: its node, else its turn's fold, else its turn. */
  anchorOf(doc: Doc): HTMLElement | null;
  /** Open the folds `doc` sits in; resolves to its node once drawn. */
  reveal(doc: Doc): Promise<HTMLElement | null>;
  /** Draw the turns a chat just shown has not drawn yet. */
  whole(): void;
  /** Stop the feed following its end (a jump moves it). */
  unpin(): void;
  /** Said right after a jump scrolled the feed. */
  jumped(): void;
  /** Focus the composer (or the feed). */
  focus(): void;
  /** Open or close the prompt outline (chat_waypoints.ts). */
  outline(): void;
}

/** The chat's turns and the docs search reads from them. */
export type Searchable = { units: FeedUnit[]; docs: Doc[] };

/** Build the docs for `units` (the host keeps the result until it draws again). */
export function searchable(units: FeedUnit[]): Searchable {
  return { units, docs: docsOf(units, { toolSummary, endText, noteText, questionsOf, isInFlight }) };
}

const SVG = "http://www.w3.org/2000/svg";
function icon(d: string): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("chat-ico");
  const p = document.createElementNS(SVG, "path");
  p.setAttribute("d", d);
  svg.append(p);
  return svg;
}
const ICON = {
  lens: "M5 1.8a3.2 3.2 0 1 1 0 6.4 3.2 3.2 0 0 1 0-6.4zM7.4 7.4 10.4 10.4",
  up: "M3 7.5 6 4.5 9 7.5",
  down: "M3 4.5 6 7.5 9 4.5",
  list: "M2 3h8M2 6h8M2 9h8",
  x: "M3 3l6 6M9 3l-6 6",
  outline: "M4.5 3h6M4.5 6h6M4.5 9h6M1.5 3h1M1.5 6h1M1.5 9h1",
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

const OPTS_KEY = "chat-find-opts";
const LIST_KEY = "chat-find-list";
/** How long after typing, and after the chat changes, the search runs again. */
const TYPE_MS = 70;
const LIVE_MS = 250;
/** Most ticks drawn, and rows the results list shows. */
const TICKS_MAX = 400;
const ROWS_MAX = 300;

const OPT_KEYS: Record<string, keyof Opts> = { KeyC: "c", KeyW: "w", KeyR: "r", KeyZ: "z" };

type HL = { set(name: string, h: unknown): void; delete(name: string): void };
function highlights(): HL | null {
  const c = (globalThis as { CSS?: { highlights?: HL } }).CSS;
  return c?.highlights && typeof (globalThis as { Highlight?: unknown }).Highlight === "function" ? c.highlights : null;
}
const Highlight = (globalThis as unknown as { Highlight: new (...r: Range[]) => unknown }).Highlight;

/** Text nodes under `node` as one string, with where each starts. */
function textMap(node: Node): { text: string; at: { n: Text; s: number }[] } {
  const at: { n: Text; s: number }[] = [];
  let text = "";
  const w = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
  for (let t = w.nextNode() as Text | null; t; t = w.nextNode() as Text | null) {
    at.push({ n: t, s: text.length });
    text += t.data;
  }
  return { text, at };
}

/** A range over [s, e) of a text map. */
function rangeOf(m: ReturnType<typeof textMap>, s: number, e: number): Range | null {
  let a: { n: Text; o: number } | null = null, z: { n: Text; o: number } | null = null;
  for (let i = 0; i < m.at.length; i++) {
    const { n, s: st } = m.at[i];
    const end = st + n.data.length;
    if (!a && s >= st && s < end) a = { n, o: s - st };
    if (e > st && e <= end) { z = { n, o: e - st }; break; }
  }
  if (!a || !z) return null;
  const r = document.createRange();
  r.setStart(a.n, a.o);
  r.setEnd(z.n, z.o);
  return r;
}

export class ChatSearch {
  readonly el = el("div", "chat-find");
  /** Ticks for every hit, in the minimap rail on the feed's right edge. */
  readonly ticks = el("div", "chat-find-ticks");
  private q = el("input", "chat-find-q");
  private n = el("span", "chat-find-n");
  private err = el("div", "chat-find-err");
  private list = el("ol", "chat-find-list");
  private listBtn: HTMLButtonElement;
  /** The search types: one chip on at a time, All by default. */
  private chips = el("div", "chat-find-chips");
  private chipBtns = new Map<ChipId, HTMLButtonElement>();
  private optBtns = new Map<keyof Opts, HTMLButtonElement>();
  private opts: Opts;
  private showList: boolean;
  private docs: Doc[] = [];
  private order = new Map<string, number>();
  private res: Result = { hits: [], error: "", capped: false };
  private cur = -1;
  private timer = 0;
  private live = 0;
  private paintFrame = 0;
  /** A jump under way: a newer one makes it stale. */
  private jump = 0;
  /** A fresh search's current hit, not gone to: the count and the list say
   *  where it is, and it is brought into view only when it is drawn. Typing
   *  never opens a fold; Enter steps on as in any find bar (with one hit it
   *  comes round to that hit), and a step opens the folds of the hit it
   *  lands on. */
  private armed = false;
  /** Where focus was before the bar opened, to give back on close. */
  private back: HTMLElement | null = null;
  /** The entry outlined for the current hit, when its text could not be painted. */
  private outlined: HTMLElement | null = null;

  constructor(private host: SearchHost) {
    this.opts = readOpts(localStorage.getItem(OPTS_KEY));
    this.showList = localStorage.getItem(LIST_KEY) === "1";
    this.el.hidden = true;
    this.el.setAttribute("role", "search");
    this.ticks.setAttribute("aria-hidden", "true");
    const row = el("div", "chat-find-row");
    const group = (cls: string, ...kids: HTMLElement[]) => {
      const g = el("span", cls);
      g.append(...kids);
      return g;
    };
    const lens = el("span", "chat-find-lens");
    lens.append(icon(ICON.lens));
    this.q.type = "text";
    this.q.placeholder = "Find in chat";
    this.q.spellcheck = false;
    this.q.autocomplete = "off";
    this.q.setAttribute("aria-label", "Find in this chat");
    this.n.setAttribute("role", "status");
    this.n.setAttribute("aria-live", "polite");
    const opt = (k: keyof Opts, label: string, title: string) => {
      const b = el("button", "chat-find-opt", label);
      b.type = "button";
      b.title = title;
      b.setAttribute("aria-label", title.replace(/ \(.*\)$/, ""));
      b.dataset.o = k;
      b.addEventListener("click", () => this.toggle(k));
      this.optBtns.set(k, b);
      return b;
    };
    const btn = (d: string, title: string, fn: () => void) => {
      const b = el("button", "chat-find-btn");
      b.type = "button";
      b.title = title;
      b.setAttribute("aria-label", title.replace(/ \(.*\)$/, ""));
      b.append(icon(d));
      b.addEventListener("click", () => {
        fn();
        if (!this.el.hidden) this.q.focus();
      });
      return b;
    };
    this.listBtn = btn(ICON.list, "Show the results list", () => this.setList(!this.showList));
    this.listBtn.classList.add("chat-find-opt");
    row.append(
      lens, this.q,
      group("chat-find-opts", opt("c", "Aa", "Match case (⌥C)"), opt("w", "ab", "Match whole word (⌥W)"),
      opt("r", ".*", "Use regular expression (⌥R)"), opt("z", "~", "Fuzzy match, ranked (⌥Z)")),
      group("chat-find-nav", this.n,
      btn(ICON.up, "Previous match (⇧Enter)", () => this.step(-1)),
      btn(ICON.down, "Next match (Enter)", () => this.step(1)),
      btn(ICON.x, "Close (Esc)", () => this.close())),
    );
    this.err.hidden = true;
    this.list.hidden = true;
    this.list.setAttribute("role", "listbox");
    this.list.setAttribute("aria-label", "Matches");
    this.chips.setAttribute("role", "radiogroup");
    this.chips.setAttribute("aria-label", "Search in");
    for (const c of CHIPS) {
      const b = el("button", "chat-find-chip", c.label);
      b.type = "button";
      b.setAttribute("role", "radio");
      b.dataset.chip = c.id;
      b.title = c.prefix ? `Only ${c.label.toLowerCase()} (${c.prefix.trim()})` : "Everything";
      b.addEventListener("click", () => this.pickChip(c.id));
      this.chipBtns.set(c.id, b);
      this.chips.append(b);
    }
    this.q.title = "Narrow it by typing bash:, file:, web: or tool:Name first";
    this.el.append(row, group("chat-find-in", this.chips, this.listBtn, this.outlineBtn()), this.err, this.list);
    this.syncOpts();
    this.syncChip();
    // What floats over the feed's top corner (the share chip) moves below
    // the bar while it shows: share.css places it by this.
    new ResizeObserver(() => this.placeBelow()).observe(this.el);

    this.q.addEventListener("input", () => {
      this.syncChip();
      clearTimeout(this.timer);
      this.timer = window.setTimeout(() => this.run(true), TYPE_MS);
    });
    // The bar's keys are its own; what it does not use goes on to the chat
    // (⌘J, ⌘G below).
    this.el.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      const plain = !e.metaKey && !e.ctrlKey;
      let used = true;
      // Enter on a button (a toggle, a chip) presses it; elsewhere it steps.
      if (e.key === "Enter" && plain && !e.altKey && !(e.target instanceof HTMLButtonElement)) this.step(e.shiftKey ? -1 : 1);
      else if (e.key === "Escape" && plain) this.close();
      else if (e.key === "ArrowDown" && plain && !e.altKey && !this.list.hidden) this.step(1);
      else if (e.key === "ArrowUp" && plain && !e.altKey && !this.list.hidden) this.step(-1);
      else if (e.altKey && plain && !e.shiftKey && OPT_KEYS[e.code]) this.toggle(OPT_KEYS[e.code]);
      else used = false;
      if (used) {
        e.preventDefault();
        e.stopPropagation();
      }
    });
    host.el.addEventListener("keydown", (e) => {
      if (e.defaultPrevented || e.isComposing || !e.metaKey || e.ctrlKey || e.altKey) return;
      const k = e.key.toLowerCase();
      if (k === "f" && !e.shiftKey) {
        e.preventDefault();
        this.open();
      } else if (k === "g" && !this.el.hidden) {
        e.preventDefault();
        this.step(e.shiftKey ? -1 : 1);
      }
    });
  }

  /** Whether the bar is showing. */
  get isOpen(): boolean {
    return !this.el.hidden;
  }

  /** Show the bar (or focus it again), the page's selection as the query
   *  when it is one short line. */
  open(): void {
    const was = document.activeElement;
    if (this.el.hidden) this.back = was instanceof HTMLElement && this.host.el.contains(was) ? was : null;
    this.el.hidden = false;
    this.host.el.classList.add("has-find");
    const sel = String(window.getSelection() ?? "").trim();
    if (sel && sel.length < 80 && !sel.includes("\n") && !this.el.contains(was)) this.q.value = sel;
    this.syncChip();
    this.q.focus();
    this.q.select();
    this.host.whole();
    this.run(true);
  }

  private placeBelow(): void {
    const at = this.el.hidden ? 0 : this.el.offsetTop + this.el.offsetHeight;
    this.host.el.style.setProperty("--chat-find-bottom", `${at}px`);
  }

  /** Hide the bar, clear its marks, and give focus back. Folds it opened stay open. */
  close(): void {
    if (this.el.hidden) return;
    this.el.hidden = true;
    this.host.el.classList.remove("has-find");
    clearTimeout(this.timer);
    clearTimeout(this.live);
    this.jump++;
    this.res = { hits: [], error: "", capped: false };
    this.cur = -1;
    this.unpaint();
    this.ticks.replaceChildren();
    const back = this.back;
    this.back = null;
    if (back?.isConnected) back.focus();
    else this.host.focus();
  }

  /** After the view drew: paint again (a redraw replaces nodes), and, when
   *  the chat changed, search again a moment after it settles. */
  drawn(changed: boolean): void {
    if (this.el.hidden || !this.q.value) return;
    this.schedulePaint();
    if (!changed) return;
    clearTimeout(this.live);
    this.live = window.setTimeout(() => this.run(false), LIVE_MS);
  }

  /** Another chat is shown: search it, from its first hit, without a jump. */
  swapped(): void {
    if (this.el.hidden) return;
    this.cur = -1;
    this.run(false);
  }

  private toggle(k: keyof Opts): void {
    this.opts = toggleOpt(this.opts, k);
    localStorage.setItem(OPTS_KEY, JSON.stringify(this.opts));
    this.syncOpts();
    this.run(true);
  }

  /** Chip `id`: its prefix in place of the query's, and search again. */
  private pickChip(id: ChipId): void {
    this.q.value = withChip(this.q.value, id);
    this.syncChip();
    this.q.focus();
    this.q.setSelectionRange(this.q.value.length, this.q.value.length);
    this.run(true);
  }

  /** The chip the query's prefix names, lit. */
  private syncChip(): void {
    const on = chipOf(this.q.value);
    for (const [id, b] of this.chipBtns) b.setAttribute("aria-checked", id === on ? "true" : "false");
  }

  /** The outline's button. Unlike the others it leaves focus where the
   *  outline puts it (its filter); the query is focused first, so the
   *  outline's Esc gives focus back to the query. */
  private outlineBtn(): HTMLButtonElement {
    const title = "Outline of the prompts (⌥⌘O)";
    const b = el("button", "chat-find-btn chat-find-outline");
    b.type = "button";
    b.title = title;
    b.setAttribute("aria-label", "Outline of the prompts");
    b.append(icon(ICON.outline));
    b.addEventListener("click", () => {
      this.q.focus();
      this.host.outline();
    });
    return b;
  }

  private setList(on: boolean): void {
    this.showList = on;
    localStorage.setItem(LIST_KEY, on ? "1" : "0");
    this.syncOpts();
    this.drawList();
    // The list takes height from the feed, or gives it back: the current match
    // stays in view. No fold opens for it.
    if (this.cur >= 0) this.showDrawn(true);
  }

  private syncOpts(): void {
    for (const [k, b] of this.optBtns) b.setAttribute("aria-pressed", this.opts[k] ? "true" : "false");
    this.listBtn.setAttribute("aria-pressed", this.showList ? "true" : "false");
  }

  /** Search again. `fresh` (typing, a toggle, opening): the first hit at or
   *  below the feed's view becomes current, shown only if it is drawn (no
   *  fold opens until Enter); otherwise keep the current one and stay put. */
  private run(fresh: boolean): void {
    clearTimeout(this.timer);
    const q = this.q.value;
    const was = this.cur >= 0 ? this.res.hits[this.cur] ?? null : null;
    this.docs = this.host.docs().docs;
    this.order = new Map(this.docs.map((d, i) => [d.key, i]));
    this.res = find(this.docs, q, this.opts);
    this.err.hidden = !this.res.error;
    this.err.textContent = this.res.error;
    this.q.classList.toggle("bad", !!this.res.error);
    if (fresh) this.cur = this.res.hits.length ? this.firstInView() : -1;
    else this.cur = keepCurrent(was, this.res.hits, this.order);
    if (!fresh && this.cur < 0 && this.res.hits.length) this.cur = 0;
    this.n.textContent = countText(this.res, this.cur, q);
    this.drawList();
    this.armed = fresh && this.cur >= 0;
    if (this.armed) this.markRow();
    this.schedulePaint();
    if (fresh && this.armed) this.showDrawn();
  }

  /** The first hit at or below the top of the feed's view (fuzzy: the best). */
  private firstInView(): number {
    if (this.opts.z) return 0;
    const top = this.host.feed.getBoundingClientRect().top;
    for (let i = 0; i < this.res.hits.length; i++) {
      const a = this.host.anchorOf(this.res.hits[i].doc);
      if (a && a.getBoundingClientRect().bottom >= top) return i;
    }
    return 0;
  }

  /** Bring the armed (or, `anyway`, the current) hit into view when it is drawn, without opening anything. */
  private showDrawn(anyway = false): void {
    const mine = this.jump;
    requestAnimationFrame(() => {
      if (mine !== this.jump || !(this.armed || anyway) || this.el.hidden) return;
      this.paint();
      const r = this.curRange()?.getBoundingClientRect();
      if (!r || (!r.width && !r.height)) return;
      const f = this.host.feed, fr = f.getBoundingClientRect();
      // The list just resized the feed: following its end would scroll the
      // match away again.
      if (anyway) this.host.unpin();
      if (r.top >= fr.top && r.bottom <= fr.bottom - this.over()) return;
      this.host.unpin();
      f.scrollTop = Math.max(0, f.scrollTop + (r.top - fr.top) - f.clientHeight / 3);
      this.host.jumped();
      this.drawTicks();
    });
  }

  /** How much of the feed's foot is under what floats over it (chat.ts). */
  private over(): number {
    return parseFloat(this.host.feed.style.getPropertyValue("--chat-float-h")) || 0;
  }

  private step(by: number): void {
    const n = this.res.hits.length;
    if (!n) return;
    void this.go(((this.cur < 0 ? (by > 0 ? -1 : 0) : this.cur) + by + n) % n, false);
  }

  /** Make hit `i` current: open its folds, scroll to it, paint. `soft`
   *  scrolls only when it is out of view. */
  private async go(i: number, soft: boolean): Promise<void> {
    this.armed = false;
    this.cur = i;
    const h = this.res.hits[i];
    const mine = ++this.jump;
    this.n.textContent = countText(this.res, i, this.q.value);
    this.markRow();
    const node = await this.host.reveal(h.doc);
    if (mine !== this.jump || this.el.hidden) return;
    this.paint();
    const target = this.curRange()?.getBoundingClientRect() ?? (node ?? this.host.anchorOf(h.doc))?.getBoundingClientRect();
    if (target) {
      const f = this.host.feed, fr = f.getBoundingClientRect();
      const out = target.top < fr.top || target.bottom > fr.bottom - this.over();
      if (!soft || out) {
        this.host.unpin();
        f.scrollTop = Math.max(0, f.scrollTop + (target.top - fr.top) - f.clientHeight / 3);
        this.host.jumped();
      }
    }
    this.drawTicks();
  }

  private drawList(): void {
    this.list.replaceChildren();
    this.list.hidden = !this.showList || !this.res.hits.length;
    if (this.list.hidden) return;
    this.list.style.maxHeight = `${Math.max(120, Math.round(this.host.el.clientHeight * 0.4))}px`;
    this.res.hits.slice(0, ROWS_MAX).forEach((h, k) => {
      const s = snippet(h);
      const li = el("li");
      li.setAttribute("role", "option");
      li.append(el("span", "where", s.where));
      const t = el("span", "what");
      for (const p of s.parts) t.append(p.mark ? el("mark", "", p.t) : document.createTextNode(p.t));
      li.append(t);
      // mousedown, so the query keeps focus.
      li.addEventListener("mousedown", (e) => {
        e.preventDefault();
        void this.go(k, false);
      });
      this.list.append(li);
    });
    this.markRow();
  }

  private markRow(): void {
    [...this.list.children].forEach((li, k) => {
      const on = k === this.cur;
      li.setAttribute("aria-selected", on ? "true" : "false");
      if (on) {
        const lr = li.getBoundingClientRect(), r = this.list.getBoundingClientRect();
        if (lr.top < r.top || lr.bottom > r.bottom) this.list.scrollTop += lr.top - r.top - 40;
      }
    });
  }

  private schedulePaint(): void {
    if (this.paintFrame) return;
    this.paintFrame = requestAnimationFrame(() => {
      this.paintFrame = 0;
      if (this.el.hidden) return;
      this.paint();
      this.drawTicks();
    });
  }

  /** Ranges for hit `h` in its drawn node, or [] when it is not drawn or
   *  its text is not there word for word. */
  private rangesFor(h: Hit, maps: Map<HTMLElement, ReturnType<typeof textMap>>): Range[] {
    const node = this.host.nodeOf(h.doc.target);
    if (!node || !node.isConnected || !this.host.feed.contains(node)) return [];
    let m = maps.get(node);
    if (!m) maps.set(node, (m = textMap(node)));
    const out: Range[] = [];
    // A subagent's step lands on its card: look for the text, any copy.
    const own = h.doc.target === h.doc.key;
    for (const [s, e] of h.spans) {
      // A listed entry (a prefix alone) has nothing to paint: it is outlined.
      if (e <= s) return [];
      const said = h.doc.text.slice(s, e);
      let at = nthIndex(m.text, said, own ? h.n : 0, this.opts.c);
      if (at < 0 && own && h.n) at = nthIndex(m.text, said, 0, this.opts.c);
      if (at < 0) return [];
      const r = rangeOf(m, at, at + said.length);
      if (!r) return [];
      out.push(r);
    }
    return out;
  }

  private curRange(): Range | null {
    const h = this.res.hits[this.cur];
    return h ? this.rangesFor(h, new Map())[0] ?? null : null;
  }

  private paint(): void {
    const hl = highlights();
    const maps = new Map<HTMLElement, ReturnType<typeof textMap>>();
    const all: Range[] = [];
    let cur: Range[] = [];
    this.res.hits.forEach((h, k) => {
      const rs = this.rangesFor(h, maps);
      if (k === this.cur) cur = rs;
      else all.push(...rs);
    });
    if (hl) {
      hl.set("chat-find", new Highlight(...all));
      hl.set("chat-find-cur", new Highlight(...cur));
    }
    // The entry itself is outlined when its hit could not be painted.
    const h = this.res.hits[this.cur];
    const node = h ? this.host.nodeOf(h.doc.target) : null;
    const want = h && node && node.isConnected && (!hl || !cur.length) ? node : null;
    if (this.outlined !== want) {
      this.outlined?.classList.remove("chat-find-on");
      want?.classList.add("chat-find-on");
      this.outlined = want;
    }
  }

  private unpaint(): void {
    const hl = highlights();
    hl?.delete("chat-find");
    hl?.delete("chat-find-cur");
    this.outlined?.classList.remove("chat-find-on");
    this.outlined = null;
  }

  /** A tick per hit (the first TICKS_MAX), where its entry or fold sits in
   *  the feed's full height. */
  private drawTicks(): void {
    const f = this.host.feed;
    // The ticks fill the minimap rail (chat_waypoints.ts) beside the feed.
    const H = f.scrollHeight;
    const fr = f.getBoundingClientRect();
    const want: HTMLElement[] = [];
    this.res.hits.slice(0, TICKS_MAX).forEach((h, k) => {
      const a = this.host.anchorOf(h.doc);
      if (!a || !H) return;
      const y = a.getBoundingClientRect().top - fr.top + f.scrollTop;
      const i = el("i", k === this.cur ? "cur" : "");
      // A share of the rail, so it holds when the list or the composer resizes it.
      i.style.top = `calc((100% - 3px) * ${Math.max(0, Math.min(1, y / H)).toFixed(4)})`;
      want.push(i);
    });
    this.ticks.replaceChildren(...want);
  }
}
