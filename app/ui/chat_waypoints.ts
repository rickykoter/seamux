// A chat pane's waypoints (chat_waypoints_model.ts holds the list): a
// minimap rail on the feed's right edge with a mark per landmark (what is
// running now, breathing; prompt, edit, error, card, compaction, pin) and the find bar's ticks; ⌥↑ and ⌥↓
// to jump between prompts; and pins on prompts and replies, kept in the
// page per session.
//
// A pin button floats over the entry under the pointer: an entry's own
// children are its text's (chat.ts textInto rebuilds them as a reply
// streams), so nothing is put inside one but a class, whose star CSS draws.
// In Touch the rail is wider, each mark takes a finger (44px), a first tap
// on a mark shows its label and a second jumps, and the pin button stays at
// full size on the entry last touched.
//
// The prompt outline (⌥⌘O, the rail's top button, the find bar's outline
// button) lists the prompts with their turns' edits, errors and cards, and
// a filter box; ↑ ↓ and Enter jump, Esc closes and gives focus back.
import type { FeedUnit } from "./chat_model";
import { fuzzyTok, type Doc } from "./chat_search_model";
import {
  currentRow, filterOutline, jumpKeysApply, marksOf, outlineOf, pickPrompt, pinsKey, railY, readPins, togglePin, waypointsOf,
  type Mark, type OutlineRow, type Waypoint,
} from "./chat_waypoints_model";
import { markKind } from "./chat_lanes_model";
import "./chat_waypoints.css";

/** Where an entry is: the key a jump lands on, its fold, its turn. */
export type Ref = Pick<Doc, "target" | "act" | "turn">;

/** What the waypoints need from the chat view (chat.ts ChatView). */
export interface WaypointsHost {
  readonly el: HTMLElement;
  readonly feed: HTMLElement;
  /** The feed's row: the rail and the pin button go in it. */
  readonly row: HTMLElement;
  /** The composer's box. */
  readonly box: HTMLTextAreaElement;
  /** The turns and their search docs (chat_search.ts searchable). */
  docs(): { units: FeedUnit[]; docs: Doc[] };
  nodeOf(key: string): HTMLElement | null;
  anchorOf(r: Ref): HTMLElement | null;
  reveal(r: Ref): Promise<HTMLElement | null>;
  /** Draw the turns a chat just shown has not drawn yet. */
  whole(): void;
  unpin(): void;
  /** Said right after a jump scrolled the feed. */
  jumped(): void;
  /** The session the chat runs ("" until its relay says). */
  session(): string;
  /** The calls a permission card waits on, by entry key. */
  waiting(): Set<string>;
}

const SVG = "http://www.w3.org/2000/svg";
/** How often the marks may be built again while the chat draws, ms. */
const THROTTLE_MS = 400;
/** One breath of a running mark, ms (chat_waypoints.css chat-map-breathe). */
const BREATH_MS = 2200;
/** Where a jumped-to entry sits below the feed's top edge, px. */
const AT = 12;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

const touch = (): boolean => document.documentElement.dataset.density === "touch";
const refOf = (w: Waypoint): Ref => ({ target: w.key, act: w.act, turn: w.turn });

function pinIcon(): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("chat-ico");
  const p = document.createElementNS(SVG, "path");
  // A five-point star.
  p.setAttribute("d", "M6 1.2 7.4 4.3 10.7 4.6 8.2 6.8 9 10.1 6 8.4 3 10.1 3.8 6.8 1.3 4.6 4.6 4.3z");
  svg.append(p);
  return svg;
}

export class ChatWaypoints {
  /** The minimap rail, on the feed's right edge. */
  readonly rail = el("div", "chat-map");
  /** When each run on the rail first showed, in whole breaths of the page
   *  clock, so all of them breathe as one. */
  private began = new Map<string, number>();
  private marksEl = el("div", "chat-map-marks");
  private tip = el("div", "chat-map-tip");
  readonly pinBtn = el("button", "chat-pin-btn");
  private wps: Waypoint[] = [];
  private docs: Doc[] = [];
  private pins = new Set<string>();
  private pinSession = "";
  /** The nodes drawn with a star now. */
  private starred = new Set<HTMLElement>();
  /** Each prompt's and reply's node, back to its key (for the pin button). */
  private keyOfNode = new WeakMap<HTMLElement, string>();
  private pinFor: { key: string; node: HTMLElement } | null = null;
  private frame = 0;
  private hideTimer = 0;
  /** Touch: the mark a first tap showed the label of. */
  /** Touch: the mark tapped once, by its first waypoint's key (marks are
   *  drawn again as the chat streams, so not by element). */
  private armed = "";
  /** When the marks were last built, and a pending throttled build. */
  private lastUpdate = 0;
  private later = 0;
  /** What the outline list shows, to skip a redraw that changes nothing. */
  private oshown = "";
  private jumpN = 0;
  /** The outline's popover, its button on the rail, and its state. */
  readonly openBtn = el("button", "chat-map-open");
  private outline = el("div", "chat-outline");
  private oq = el("input", "chat-outline-q");
  private olist = el("ol", "chat-outline-list");
  private orows: { row: OutlineRow; at: number[] }[] = [];
  private osel = 0;
  private oback: HTMLElement | null = null;

  constructor(private host: WaypointsHost) {
    this.rail.setAttribute("aria-label", "Waypoints");
    this.rail.setAttribute("role", "navigation");
    this.rail.append(this.marksEl);
    this.tip.hidden = true;
    this.tip.setAttribute("role", "tooltip");
    this.pinBtn.type = "button";
    this.pinBtn.hidden = true;
    this.pinBtn.append(pinIcon());
    this.pinBtn.addEventListener("mousedown", (e) => e.preventDefault());
    this.pinBtn.addEventListener("click", () => {
      if (this.pinFor) this.togglePin(this.pinFor.key);
    });
    this.pinBtn.addEventListener("pointerenter", () => clearTimeout(this.hideTimer));
    this.pinBtn.addEventListener("pointerleave", () => this.hidePinSoon());
    host.row.append(this.rail, this.pinBtn, this.tip, this.openBtn, this.outline);
    this.buildOutline();

    const feed = host.feed;
    feed.addEventListener("pointerover", (e) => this.hover(e.target as Node));
    feed.addEventListener("pointerleave", () => this.hidePinSoon());
    feed.addEventListener("scroll", () => this.placePin(), { passive: true });
    // A fold opening or closing moves everything below it.
    feed.addEventListener("toggle", () => this.schedule(), true);
    new ResizeObserver(() => this.schedule()).observe(feed);

    host.el.addEventListener("keydown", (e) => {
      if (e.defaultPrevented || e.isComposing) return;
      // ⌥⌘O: the outline (⌘⇧O is the sheet's other tabs). By code: ⌥ changes the key.
      if (e.altKey && e.metaKey && !e.ctrlKey && !e.shiftKey && e.code === "KeyO") {
        e.preventDefault();
        this.toggleOutline();
        return;
      }
      if (!e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
      if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
      const t = e.target as HTMLElement;
      const where = t === host.box ? "composer"
        : host.feed.contains(t) && !(t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) ? "feed"
        : t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement || t.isContentEditable ? "field"
        : "other";
      if (!jumpKeysApply(where, host.box.value)) return;
      e.preventDefault();
      this.promptJump(e.key === "ArrowUp" ? -1 : 1);
    });
  }

  /** The waypoint list as drawn last (the outline reads it). */
  list(): Waypoint[] {
    return this.wps;
  }

  isPinned(key: string): boolean {
    return this.pins.has(key);
  }

  /** After the view drew: the list, the stars and the marks again, at most
   *  every THROTTLE_MS (a streaming reply draws every frame, and a build
   *  reads the whole chat), and not at all when nothing was drawn. */
  drawn(changed: boolean): void {
    if (!changed || this.frame || this.later) return;
    const wait = this.lastUpdate + THROTTLE_MS - performance.now();
    if (wait <= 0) this.schedule();
    else this.later = window.setTimeout(() => {
      this.later = 0;
      this.schedule();
    }, wait);
  }

  /** Another chat is shown: drop the old one's marks, stars and outline rows
   *  now (it may draw nothing for a while), without waiting on the throttle. */
  swapped(): void {
    this.armed = "";
    this.tip.hidden = true;
    clearTimeout(this.later);
    this.later = 0;
    this.closeOutline(false);
    this.schedule();
  }

  private schedule(): void {
    if (this.frame) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.update();
    });
  }

  private update(): void {
    this.lastUpdate = performance.now();
    const s = this.host.session();
    if (s !== this.pinSession) {
      this.pinSession = s;
      this.pins = s ? readPins(localStorage.getItem(pinsKey(s))) : new Set();
    }
    const { units, docs } = this.host.docs();
    this.docs = docs;
    this.wps = waypointsOf(this.docs, units, this.pins, this.host.waiting());
    this.keyOfNode = new WeakMap();
    for (const d of this.docs) {
      if (d.kind !== "you" && d.kind !== "claude") continue;
      const n = this.host.nodeOf(d.key);
      if (n) this.keyOfNode.set(n, d.key);
    }
    this.drawStars();
    this.drawMarks();
    this.placePin();
  }

  // ---- the outline ----

  private buildOutline(): void {
    const glyph = (d: string) => {
      const svg = document.createElementNS(SVG, "svg");
      svg.setAttribute("viewBox", "0 0 12 12");
      svg.setAttribute("aria-hidden", "true");
      svg.classList.add("chat-ico");
      const p = document.createElementNS(SVG, "path");
      p.setAttribute("d", d);
      svg.append(p);
      return svg;
    };
    this.openBtn.type = "button";
    this.openBtn.hidden = true;
    this.openBtn.title = "Outline of the prompts (⌥⌘O)";
    this.openBtn.setAttribute("aria-label", "Outline of the prompts");
    this.openBtn.setAttribute("aria-haspopup", "dialog");
    // Numbered lines: an outline.
    this.openBtn.append(glyph("M4.5 3h6M4.5 6h6M4.5 9h6M1.5 3h1M1.5 6h1M1.5 9h1"));
    this.openBtn.addEventListener("mousedown", (e) => e.preventDefault());
    this.openBtn.addEventListener("click", () => this.toggleOutline());
    this.outline.hidden = true;
    this.outline.setAttribute("role", "dialog");
    this.outline.setAttribute("aria-label", "Prompts in this chat");
    const head = el("div", "chat-outline-head");
    head.append(el("span", "chat-outline-title", "Prompts"));
    this.oq.type = "text";
    this.oq.placeholder = "Filter prompts";
    this.oq.spellcheck = false;
    this.oq.autocomplete = "off";
    this.oq.setAttribute("aria-label", "Filter prompts");
    head.append(this.oq);
    this.olist.setAttribute("role", "listbox");
    this.olist.setAttribute("aria-label", "Prompts");
    this.outline.append(head, this.olist);
    this.oq.addEventListener("input", () => {
      this.osel = 0;
      this.drawOutline();
    });
    this.outline.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      let used = true;
      if (e.key === "ArrowDown") this.moveSel(1);
      else if (e.key === "ArrowUp") this.moveSel(-1);
      else if (e.key === "Enter") this.pick(this.osel);
      else if (e.key === "Escape") this.closeOutline(true);
      else used = false;
      if (used) {
        e.preventDefault();
        e.stopPropagation();
      }
    });
    // A press inside keeps focus in the filter, so its keys (Esc) still work.
    this.outline.addEventListener("mousedown", (e) => {
      if (e.target !== this.oq) e.preventDefault();
    });
    // A press outside closes it (its own button toggles it).
    document.addEventListener("pointerdown", (e) => {
      const t = e.target as Node;
      if (this.outline.hidden || this.outline.contains(t) || this.openBtn.contains(t)) return;
      if (t instanceof Element && t.closest(".chat-find-outline")) return;
      this.closeOutline(false);
    }, true);
  }

  get outlineOpen(): boolean {
    return !this.outline.hidden;
  }

  toggleOutline(): void {
    if (this.outline.hidden) this.openOutline();
    else this.closeOutline(true);
  }

  openOutline(): void {
    this.host.whole();
    this.update();
    const a = document.activeElement;
    this.oback = a instanceof HTMLElement && this.host.el.contains(a) && !this.outline.contains(a) ? a : null;
    this.oq.value = "";
    const rows = outlineOf(this.wps);
    const top = this.host.feed.getBoundingClientRect().top;
    this.osel = currentRow(rows.map((r) => this.host.anchorOf(refOf(r.wp))?.getBoundingClientRect().top ?? Infinity).map((t) => t - top), AT);
    this.outline.hidden = false;
    this.openBtn.setAttribute("aria-expanded", "true");
    this.oshown = "";
    this.drawOutline();
    this.oq.focus();
  }

  closeOutline(giveBack: boolean): void {
    if (this.outline.hidden) return;
    this.outline.hidden = true;
    this.openBtn.setAttribute("aria-expanded", "false");
    const back = this.oback;
    this.oback = null;
    // Back where it was opened from; opened with nothing focused (a click on
    // a button that takes no focus), the feed, so keys still reach the chat.
    if (giveBack) (back?.isConnected ? back : this.host.feed).focus({ preventScroll: true });
  }

  private drawOutline(): void {
    this.orows = filterOutline(outlineOf(this.wps), this.oq.value, fuzzyTok);
    if (this.osel >= this.orows.length) this.osel = Math.max(0, this.orows.length - 1);
    const items = this.orows.map(({ row, at }, i) => {
      const li = el("li", "chat-outline-row");
      li.setAttribute("role", "option");
      li.append(el("span", "no", String(row.no)));
      const t = el("span", "t");
      const set = new Set(at);
      let run = "", on = false;
      const flush = () => {
        if (run) t.append(on ? el("mark", "", run) : document.createTextNode(run));
        run = "";
      };
      [...row.label].forEach((ch, k) => {
        if (set.has(k) !== on) { flush(); on = set.has(k); }
        run += ch;
      });
      flush();
      li.append(t);
      if (row.pinned) li.append(el("span", "star"));
      const badge = (kind: string, n: number, what: string) => {
        if (!n) return;
        const b = el("span", `b ${kind}`, String(n));
        b.title = `${n} ${what}${n > 1 ? "s" : ""}`;
        b.prepend(el("i"));
        li.append(b);
      };
      badge("edit", row.edits, "edit");
      badge("error", row.errors, "error");
      badge("card", row.cards, "card");
      li.addEventListener("mousedown", (e) => e.preventDefault());
      li.addEventListener("click", () => this.pick(i));
      return li;
    });
    if (!items.length) items.push(el("li", "chat-outline-none", this.oq.value ? "No prompt matches" : "No prompts yet"));
    // The chat drew but the rows read the same: keep the list, and where the
    // person scrolled it.
    const shown = JSON.stringify([this.oq.value, this.orows.map(({ row, at }) => [row.no, row.label, row.pinned, row.edits, row.errors, row.cards, at])]);
    if (shown === this.oshown && this.olist.childElementCount) return;
    this.oshown = shown;
    this.olist.replaceChildren(...items);
    this.markSel();
  }

  private moveSel(by: number): void {
    if (!this.orows.length) return;
    this.osel = (this.osel + by + this.orows.length) % this.orows.length;
    this.markSel();
  }

  private markSel(): void {
    [...this.olist.children].forEach((li, k) => {
      const on = k === this.osel && li.classList.contains("chat-outline-row");
      li.setAttribute("aria-selected", on ? "true" : "false");
      if (on) (li as HTMLElement).scrollIntoView({ block: "nearest" });
    });
  }

  private pick(i: number): void {
    const r = this.orows[i];
    if (!r) return;
    this.closeOutline(true);
    void this.jump(r.row.wp, true);
  }

  private drawStars(): void {
    const want = new Set<HTMLElement>();
    for (const k of this.pins) {
      const n = this.host.nodeOf(k);
      if (n && n.isConnected) want.add(n);
    }
    for (const n of this.starred) if (!want.has(n)) n.classList.remove("chat-pinned");
    for (const n of want) n.classList.add("chat-pinned");
    this.starred = want;
  }

  /** A mark per waypoint (merged within 4px), where its entry (or the fold
   *  holding it) sits in the feed's full height. */
  private drawMarks(): void {
    const f = this.host.feed;
    const scrolls = f.scrollHeight > f.clientHeight + 1;
    this.rail.classList.toggle("on", scrolls);
    this.rail.closest(".chat-view")?.classList.toggle("has-map", scrolls);
    this.openBtn.hidden = !scrolls || !this.wps.some((w) => w.kind === "prompt");
    if (!this.outline.hidden) this.drawOutline();
    if (!scrolls) {
      this.marksEl.replaceChildren();
      return;
    }
    const fr = f.getBoundingClientRect();
    // In Touch each mark is a tap tall: marks closer than that merge, and the
    // track is inset by half a tap so none hangs off the rail's ends.
    const tap = touch() ? parseFloat(getComputedStyle(this.rail).getPropertyValue("--tap")) || 44 : 0;
    const pad = tap / 2;
    const track = this.rail.clientHeight - 2 * pad;
    const placed: { y: number; wp: Waypoint }[] = [];
    for (const wp of this.wps) {
      const a = this.host.anchorOf(refOf(wp));
      if (!a) continue;
      placed.push({ y: pad + railY(a.getBoundingClientRect().top - fr.top + f.scrollTop, f.scrollHeight, track), wp });
    }
    const now = performance.now();
    const runs = new Set(this.wps.filter((w) => w.kind === "run").map((w) => w.key));
    for (const k of this.began.keys()) if (!runs.has(k)) this.began.delete(k);
    for (const k of runs) if (!this.began.has(k)) this.began.set(k, now - (now % BREATH_MS));
    const marks = marksOf(placed, tap || 4);
    this.marksEl.replaceChildren(...marks.map((m) => this.markEl(m)));
  }

  private markEl(m: Mark): HTMLElement {
    const b = el("button", `chat-map-mark ${m.kind}${m.items.length > 1 ? " many" : ""}`);
    b.type = "button";
    b.tabIndex = -1;
    b.style.top = `${m.y}px`;
    b.setAttribute("aria-label", m.label);
    b.dataset.kind = m.kind;
    const id = `${m.items[0].kind}:${m.items[0].key}`;
    b.append(el("i"));
    // The mark a click goes to: what runs, when a merged mark holds some.
    let go = m.items[0];
    if (m.kind === "run") {
      const runs = m.items.filter((w) => w.kind === "run");
      go = runs[0];
      // The lanes' own waymarkers (chat_lanes.ts): an agent's shows over a command's.
      const kinds = runs.map((w) => markKind(w.tool ?? ""));
      b.dataset.run = kinds.find((k) => k === "spawn") ?? kinds[0];
      // Marks are built again as the chat draws: each goes on from when its
      // newest run began, so the breathing never jumps and does end.
      b.style.setProperty("--breath", `${-Math.round(performance.now() - Math.max(...runs.map((w) => this.began.get(w.key) ?? 0)))}ms`);
    }
    b.addEventListener("pointerenter", () => this.showTip(b, m.label));
    b.addEventListener("pointerleave", () => {
      if (this.armed !== id) this.tip.hidden = true;
    });
    b.addEventListener("click", () => {
      // Touch: a first tap says what the mark is; a second goes there.
      if (touch() && this.armed !== id) {
        this.armed = id;
        this.showTip(b, m.label);
        return;
      }
      this.armed = "";
      this.tip.hidden = true;
      void this.jump(go, true);
    });
    return b;
  }

  private showTip(mark: HTMLElement, label: string): void {
    this.tip.textContent = label;
    this.tip.hidden = false;
    const rr = this.host.row.getBoundingClientRect(), mr = mark.getBoundingClientRect();
    const h = this.tip.offsetHeight;
    this.tip.style.top = `${Math.max(4, Math.min(rr.height - h - 4, mr.top - rr.top + mr.height / 2 - h / 2))}px`;
  }

  /** Go to waypoint `w`: open its folds, put it near the feed's top, flash it. */
  async jump(w: Waypoint, flash: boolean): Promise<void> {
    const mine = ++this.jumpN;
    const node = await this.host.reveal(refOf(w));
    if (mine !== this.jumpN || !node) return;
    const f = this.host.feed;
    this.host.unpin();
    f.scrollTop = Math.max(0, f.scrollTop + node.getBoundingClientRect().top - f.getBoundingClientRect().top - AT);
    this.host.jumped();
    if (flash) {
      node.classList.remove("chat-wp-flash");
      void node.offsetWidth;
      node.classList.add("chat-wp-flash");
      setTimeout(() => node.classList.remove("chat-wp-flash"), 900);
    }
  }

  /** ⌥↑ / ⌥↓: the prompt above or below the feed's top edge. */
  private promptJump(dir: -1 | 1): void {
    this.host.whole();
    const prompts = this.wps.filter((w) => w.kind === "prompt");
    const top = this.host.feed.getBoundingClientRect().top;
    const tops = prompts.map((w) => {
      const a = this.host.anchorOf(refOf(w));
      return a ? a.getBoundingClientRect().top - top : Number.NaN;
    });
    const i = pickPrompt(tops, dir, AT);
    if (i >= 0) void this.jump(prompts[i], false);
  }

  // ---- pins ----

  private hover(t: Node): void {
    const n = (t instanceof Element ? t : t.parentElement)?.closest<HTMLElement>(".chat-msg-u, .chat-msg-a");
    const key = n ? this.keyOfNode.get(n) : undefined;
    if (!n || !key) return;
    clearTimeout(this.hideTimer);
    this.pinFor = { key, node: n };
    this.placePin();
  }

  private hidePinSoon(): void {
    // In Touch the button stays on the entry last touched.
    if (touch()) return;
    clearTimeout(this.hideTimer);
    this.hideTimer = window.setTimeout(() => {
      this.pinBtn.hidden = true;
      this.pinFor = null;
    }, 250);
  }

  private placePin(): void {
    const p = this.pinFor;
    if (!p || !p.node.isConnected) {
      this.pinBtn.hidden = true;
      return;
    }
    const on = this.pins.has(p.key);
    this.pinBtn.setAttribute("aria-pressed", on ? "true" : "false");
    const label = on ? "Unpin this message" : "Pin this message";
    this.pinBtn.title = label;
    this.pinBtn.setAttribute("aria-label", label);
    // The user's bubble, or the reply: its top right corner.
    const box = (p.node.querySelector<HTMLElement>(":scope > .chat-bubble") ?? p.node).getBoundingClientRect();
    const rr = this.host.row.getBoundingClientRect(), fr = this.host.feed.getBoundingClientRect();
    const top = box.top - rr.top;
    if (box.bottom < fr.top || box.top > fr.bottom - 10) {
      this.pinBtn.hidden = true;
      return;
    }
    this.pinBtn.hidden = false;
    const w = this.pinBtn.offsetWidth || 22;
    // A finger's star is too big to sit on the words. It stands in the space
    // left of a bubble. A reply has none: there it goes past the end of the
    // last line, or in the gap above when that line runs the full width.
    const big = w > 30;
    const beside = box.left - rr.left - w - 4;
    if (big && beside >= fr.left - rr.left) {
      this.pinBtn.style.top = `${Math.max(fr.top - rr.top + 2, top)}px`;
      this.pinBtn.style.left = `${beside}px`;
      return;
    }
    const words = document.createRange();
    words.selectNodeContents(p.node);
    const last = big ? [...words.getClientRects()].filter((r) => r.width > 0).pop() : undefined;
    if (last && last.right + w + 4 <= box.right && last.bottom <= fr.bottom) {
      this.pinBtn.style.top = `${Math.max(fr.top - rr.top + 2, last.top - rr.top - 6)}px`;
      this.pinBtn.style.left = `${box.right - rr.left - w}px`;
      return;
    }
    this.pinBtn.style.top = `${Math.max(fr.top - rr.top + 2, top - (big ? w * 0.85 : w / 2))}px`;
    this.pinBtn.style.left = `${box.right - rr.left - (big ? w : w / 2)}px`;
  }

  private togglePin(key: string): void {
    const s = this.host.session();
    if (!s) return;
    this.pins = togglePin(this.pins, key);
    localStorage.setItem(pinsKey(s), JSON.stringify([...this.pins]));
    this.update();
  }
}
