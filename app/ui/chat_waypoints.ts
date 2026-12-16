// A chat pane's waypoints (chat_waypoints_model.ts holds the list): a
// minimap rail on the feed's right edge with a mark per landmark (prompt,
// edit, error, card, compaction, pin) and the find bar's ticks; ⌥↑ and ⌥↓
// to jump between prompts; and pins on prompts and replies, kept in the
// page per session.
//
// A pin button floats over the entry under the pointer: an entry's own
// children are its text's (chat.ts textInto rebuilds them as a reply
// streams), so nothing is put inside one but a class, whose star CSS draws.
// In Touch the rail is wider, each mark takes a finger (44px), a first tap
// on a mark shows its label and a second jumps, and the pin button stays at
// full size on the entry last touched.
import { endText, noteText, questionsOf, toolSummary, type FeedUnit } from "./chat_model";
import { docsOf, type Doc } from "./chat_search_model";
import {
  jumpKeysApply, marksOf, pickPrompt, pinsKey, railY, readPins, togglePin, waypointsOf,
  type Mark, type Waypoint,
} from "./chat_waypoints_model";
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
  units(): FeedUnit[];
  nodeOf(key: string): HTMLElement | null;
  anchorOf(r: Ref): HTMLElement | null;
  reveal(r: Ref): Promise<HTMLElement | null>;
  unpin(): void;
  /** The session the chat runs ("" until its relay says). */
  session(): string;
}

const SVG = "http://www.w3.org/2000/svg";
const FMT = { toolSummary, endText, noteText, questionsOf };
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
  private armed: HTMLElement | null = null;
  private jumpN = 0;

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
    host.row.append(this.rail, this.pinBtn, this.tip);

    const feed = host.feed;
    feed.addEventListener("pointerover", (e) => this.hover(e.target as Node));
    feed.addEventListener("pointerleave", () => this.hidePinSoon());
    feed.addEventListener("scroll", () => this.placePin(), { passive: true });
    // A fold opening or closing moves everything below it.
    feed.addEventListener("toggle", () => this.schedule(), true);
    new ResizeObserver(() => this.schedule()).observe(feed);

    host.el.addEventListener("keydown", (e) => {
      if (e.defaultPrevented || e.isComposing || !e.altKey || e.metaKey || e.ctrlKey || e.shiftKey) return;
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

  /** After the view drew: the list, the stars and the marks again, on the next frame. */
  drawn(): void {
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
    const s = this.host.session();
    if (s !== this.pinSession) {
      this.pinSession = s;
      this.pins = s ? readPins(localStorage.getItem(pinsKey(s))) : new Set();
    }
    const units = this.host.units();
    this.docs = docsOf(units, FMT);
    this.wps = waypointsOf(this.docs, units, this.pins);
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
    if (!scrolls) {
      this.marksEl.replaceChildren();
      return;
    }
    const fr = f.getBoundingClientRect();
    const track = this.rail.clientHeight;
    const placed: { y: number; wp: Waypoint }[] = [];
    for (const wp of this.wps) {
      const a = this.host.anchorOf(refOf(wp));
      if (!a) continue;
      placed.push({ y: railY(a.getBoundingClientRect().top - fr.top + f.scrollTop, f.scrollHeight, track), wp });
    }
    const marks = marksOf(placed, 4);
    this.marksEl.replaceChildren(...marks.map((m) => this.markEl(m)));
  }

  private markEl(m: Mark): HTMLElement {
    const b = el("button", `chat-map-mark ${m.kind}${m.items.length > 1 ? " many" : ""}`);
    b.type = "button";
    b.tabIndex = -1;
    b.style.top = `${m.y}px`;
    b.setAttribute("aria-label", m.label);
    b.dataset.kind = m.kind;
    b.append(el("i"));
    b.addEventListener("pointerenter", () => this.showTip(b, m.label));
    b.addEventListener("pointerleave", () => {
      if (this.armed !== b) this.tip.hidden = true;
    });
    b.addEventListener("click", () => {
      // Touch: a first tap says what the mark is; a second goes there.
      if (touch() && this.armed !== b) {
        this.armed = b;
        this.showTip(b, m.label);
        return;
      }
      this.armed = null;
      this.tip.hidden = true;
      void this.jump(m.items[0], true);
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
    if (flash) {
      node.classList.remove("chat-wp-flash");
      void node.offsetWidth;
      node.classList.add("chat-wp-flash");
      setTimeout(() => node.classList.remove("chat-wp-flash"), 900);
    }
  }

  /** ⌥↑ / ⌥↓: the prompt above or below the feed's top edge. */
  private promptJump(dir: -1 | 1): void {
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
    this.pinBtn.style.top = `${Math.max(fr.top - rr.top + 2, top - w / 2)}px`;
    this.pinBtn.style.left = `${box.right - rr.left - w / 2}px`;
  }

  private togglePin(key: string): void {
    const s = this.host.session();
    if (!s) return;
    this.pins = togglePin(this.pins, key);
    localStorage.setItem(pinsKey(s), JSON.stringify([...this.pins]));
    this.update();
  }
}
