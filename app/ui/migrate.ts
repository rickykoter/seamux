// The launch banner at the top of the Dock: tmux panes that stopped with
// their server and can restart (crates/seamux-app/src/migrate_app.rs).
//
// It never blocks the app, and it is one line in the rail whatever it says:
// what waits, the one-click "all" button, Review and Later. Review opens the
// list in a popover anchored under the banner, floating over the rail and
// the terminal, so the board under the banner never moves. In the list a
// row is its own button (click, or Enter): it restarts that one; a busy one
// (working, or waiting on you) is asked to restart once idle instead, and
// the banner restarts it when it gets there. × forgets a row.
// It asks again whenever the registry changes (hub:reg), so it shows the
// moment the tmux server dies, not only at launch. A tucked worktree's
// session is counted on the line ("and 1 tucked (stays tucked)") but never
// named, not even when its restart fails, and the one-click "all" restarts
// it too: it comes back still tucked.
// Later hides the banner until a session it did not show stops (or the next
// launch), and it hides itself once
// nothing is left to restart (after a line on how it went). When all that is
// left failed, the line says so with Try again and Dismiss, and the list
// names each untucked failure on its own row with its own Try again: a failed
// restart stays on offer (the registry keeps its gone pane), so trying again
// is the same apply.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

type Kind = "restart";
type Offer = { kind: Kind; pane: string; ws: string; title: string; cwd: string; claude: string; state: string; busy: boolean; tucked?: boolean };

/** How often a queued busy session is looked at again. */
const POLL_MS = 3000;
/** How long the last result stays once nothing is left, before the banner goes. */
const DONE_MS = 4000;
/** A list row's height (migrate.css .migrate-row): the list is cut on whole rows. */
const ROW_H = 30;
/** The most rows the list shows before it scrolls. */
const MAX_ROWS = 6;
/** The "+N more" line's height (newws.css .migrate-more), kept out of the list's room. */
const MORE_H = 18;

const STATE: Record<string, string> = {
  working: "working",
  needs_input: "needs you",
  idle: "idle",
  ended: "ended",
  "": "stopped",
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

/** A circular arrow: these sessions can come back. */
function mark(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const s = document.createElementNS(ns, "svg");
  s.setAttribute("class", "migrate-mark");
  s.setAttribute("viewBox", "0 0 16 16");
  s.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", "M13 8a5 5 0 1 1-1.5-3.55M13 2.5v3h-3");
  p.setAttribute("fill", "none");
  p.setAttribute("stroke", "currentColor");
  p.setAttribute("stroke-width", "1.6");
  p.setAttribute("stroke-linecap", "round");
  p.setAttribute("stroke-linejoin", "round");
  s.append(p);
  return s;
}

function button(text: string, cls = ""): HTMLButtonElement {
  const b = el("button", `sheet-btn${cls ? " " + cls : ""}`, text);
  b.type = "button";
  return b;
}

const key = (o: Offer) => `${o.kind}:${o.pane.toUpperCase()}`;
const nameOf = (o: Offer) => o.title || o.cwd.split("/").pop() || o.pane.slice(0, 8);

/** What waits. `short` is the banner's own line, where the rail is narrow
 *  ("8 sessions stopped"); the long form ("... with tmux") is its tooltip
 *  and the popover's heading. */
export function summary(offers: Offer[], short = false): string {
  const restarts = offers.filter((o) => o.kind === "restart");
  const n = restarts.filter((o) => !o.tucked).length;
  const t = restarts.length - n;
  const tail = short ? "" : " with tmux";
  if (!n && !t) return "";
  // Only tucked ones: say so, or the line would read as nothing. Either
  // way the line says a restart keeps them tucked.
  if (!n) return t === 1 ? `1 tucked session stopped${tail}, stays tucked` : `${t} tucked sessions stopped${tail}, stay tucked`;
  const head = n === 1 ? `1 session stopped${tail}` : `${n} sessions stopped${tail}`;
  return t ? `${head}, and ${t} tucked (${t === 1 ? "stays" : "stay"} tucked)` : head;
}

function verb(_o: Offer): string {
  return "Restart";
}

export class MigrateBanner {
  readonly el = el("section", "migrate");
  private line = el("span", "migrate-line");
  /** The list, floating: on the body, so opening it moves nothing in the rail. */
  private pop = el("div", "migrate-pop");
  private popHead = el("p", "migrate-pop-head");
  private list = el("div", "migrate-list");
  private say = el("p", "migrate-say");
  /** Under the list while rows wait below it: how many. */
  private more = el("p", "migrate-more");
  private offers: Offer[] = [];
  /** Hidden from this launch's list: declined with ×. */
  private skipped = new Set<string>();
  /** Busy ones asked to move once idle. */
  private queued = new Set<string>();
  /** Moving now: its row stays disabled. */
  private running = new Set<string>();
  private open = false;
  /** The line's words, longest first (say). */
  private words: string[] = [];
  private timer = 0;
  private doneTimer = 0;
  /** How many moved this launch, by what was done to them, for the closing line. */
  private moved = new Map<string, number>();
  /** What failed this run, by session, kept so a later success cannot hide
   *  it; a retry replaces its entry, and a retry that works clears it. */
  private failed = new Map<string, string>();
  /** The offers that failed, kept to try them again. */
  private failedOffers = new Map<string, Offer>();
  /** Later was pressed: the banner stays away until a session it did not
   *  show stops (another server death), or the next launch. */
  private closed = false;
  /** The sessions on offer when Later was pressed. */
  private laterSeen = new Set<string>();
  /** An ask in flight, and whether another was wanted meanwhile: hub:reg
   *  comes in bursts (every restart writes the registry). */
  private asking: Promise<void> | null = null;
  private askAgain = false;
  private review = button("Review", "migrate-review");
  private later = button("Later", "migrate-later");
  /** Failed: the failed ones again. */
  private retry = button("Try again", "migrate-retry");
  /** The banner line's one-click button: every idle one at once. */
  private all = button("", "migrate-all");

  constructor() {
    this.el.hidden = true;
    this.el.setAttribute("aria-label", "Sessions that can move");
    this.all.addEventListener("click", () => {
      for (const o of this.idle()) void this.apply(o);
    });
    const review = this.review;
    review.setAttribute("aria-expanded", "false");
    review.setAttribute("aria-haspopup", "dialog");
    review.addEventListener("click", () => this.toggle(!this.open));
    this.retry.addEventListener("click", () => {
      for (const o of this.retryable()) void this.apply(o);
    });
    this.later.addEventListener("click", () => this.close());
    const acts = el("div", "migrate-acts");
    acts.append(this.all, this.retry, review, this.later);
    this.el.append(mark(), this.line, acts);

    this.pop.hidden = true;
    this.pop.setAttribute("role", "dialog");
    this.pop.setAttribute("aria-label", "Sessions to restart");
    this.say.hidden = true;
    this.more.hidden = true;
    this.more.setAttribute("aria-hidden", "true");
    this.list.setAttribute("role", "list");
    this.list.addEventListener("scroll", () => this.fade());
    this.pop.append(this.popHead, this.list, this.more, this.say);
    this.pop.addEventListener("keydown", (e) => this.key(e));
    document.body.append(this.pop);
    // Esc anywhere, and a click outside, close the list. A click in the
    // board's frame never reaches this document; the window's blur says it.
    window.addEventListener(
      "keydown",
      (e) => {
        if (!this.open || e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        this.toggle(false, true);
      },
      true,
    );
    document.addEventListener(
      "mousedown",
      (e) => {
        const t = e.target as Node;
        if (this.open && !this.pop.contains(t) && !this.review.contains(t)) this.toggle(false);
      },
      true,
    );
    window.addEventListener("blur", () => this.open && this.toggle(false));
    // The rail is resized by its grip, not the window: follow the banner.
    new ResizeObserver(() => {
      this.fit();
      if (this.open) this.place();
    }).observe(this.el);
    window.addEventListener("resize", () => this.open && this.place());
  }

  /** Ask at launch, and again whenever the registry changes: a server that
   *  dies moves its panes to gone, which is a registry change. Nothing shows
   *  when nothing waits. */
  async start(): Promise<void> {
    void listen("hub:reg", () => void this.refresh());
    await this.refresh();
  }

  private toggle(open: boolean, refocus = false): void {
    this.open = open;
    this.review.setAttribute("aria-expanded", String(open));
    this.review.classList.toggle("on", open);
    this.draw();
    if (open) this.list.querySelector<HTMLElement>(".migrate-go:not([aria-disabled='true'])")?.focus();
    else if (refocus) this.review.focus();
  }

  /** One ask at a time; a call while one runs asks once more after it. */
  private refresh(): Promise<void> {
    if (this.asking) {
      this.askAgain = true;
      return this.asking;
    }
    this.asking = (async () => {
      do {
        this.askAgain = false;
        await this.ask();
      } while (this.askAgain);
    })().finally(() => (this.asking = null));
    return this.asking;
  }

  private async ask(): Promise<void> {
    let answered = true;
    try {
      this.offers = (await invoke<Offer[] | null>("migrate_offers")) ?? [];
    } catch (e) {
      // A failed read says nothing about what is gone: the offers it last
      // read stay, so a banner already showing does not vanish (a restart
      // that no longer applies says so when tried).
      answered = false;
      console.error("migrate", e);
    }
    // After Later, a session it did not show (the server died again)
    // brings the banner back, with everything waiting. A session that left
    // the offers (restarted, or forgotten) is forgotten here too: if the
    // server dies again it comes back under the same id, and that must
    // bring the banner back. Only on an answer: a failed ask says nothing
    // about what left.
    if (answered) {
      const now = new Set(this.offers.map(key));
      this.laterSeen = new Set([...this.laterSeen].filter((k) => now.has(k)));
      if (this.closed && this.offers.some((o) => !this.laterSeen.has(key(o)))) {
        this.closed = false;
        this.reset();
      }
    }
    this.draw();
    // Queued busy ones that went idle: move them now.
    for (const o of this.offers) if (this.queued.has(key(o)) && !o.busy) void this.apply(o);
    window.clearTimeout(this.timer);
    if (this.queued.size) this.timer = window.setTimeout(() => void this.refresh(), POLL_MS);
  }

  private shown(): Offer[] {
    return this.offers.filter((o) => !this.skipped.has(key(o)));
  }

  private idle(): Offer[] {
    return this.shown().filter((o) => !o.busy && !this.running.has(key(o)) && !this.failed.has(key(o)));
  }

  /** The failed ones that can be tried again: the fresh offer when it is
   *  still listed, else the one kept from the failure. */
  private retryable(): Offer[] {
    return [...this.failedOffers].filter(([k]) => !this.skipped.has(k) && !this.running.has(k)).map(([k, o]) => this.offers.find((x) => key(x) === k) ?? o);
  }

  /** The list's rows: every offer still shown but a tucked one (counted on
   *  the line, never named, failed or not), and any untucked failure the
   *  backend no longer lists (kept to try again). */
  private rows(): Offer[] {
    const offers = this.shown().filter((o) => !o.tucked);
    const listed = new Set(offers.map(key));
    const gone = [...this.failedOffers].filter(([k, o]) => !o.tucked && !listed.has(k) && !this.skipped.has(k)).map(([, o]) => o);
    return [...offers, ...gone];
  }

  private close(): void {
    this.laterSeen = new Set(this.offers.map(key));
    window.clearTimeout(this.timer);
    window.clearTimeout(this.doneTimer);
    this.queued.clear();
    this.closed = true;
    this.el.hidden = true;
    this.shut();
  }

  /** The list goes, without a redraw. */
  private shut(): void {
    if (!this.open && this.pop.hidden) return;
    this.open = false;
    this.pop.hidden = true;
    this.review.setAttribute("aria-expanded", "false");
    this.review.classList.remove("on");
  }

  /** A run is over (the banner went): its tally starts again. */
  private reset(): void {
    this.moved.clear();
    this.failed.clear();
    this.failedOffers.clear();
    this.say.textContent = "";
    this.say.hidden = true;
    this.el.classList.remove("done", "failed");
  }

  /** The line's words, or the first shorter form that fits when the rail is
   *  too narrow for them: the line is one line at any width. The long words
   *  stay in its tooltip. */
  private setLine(text: string, ...shorter: string[]): void {
    this.words = [text, ...shorter];
    this.fit();
  }

  private fit(): void {
    if (!this.words[0]) return;
    for (const w of this.words) {
      this.line.textContent = w;
      if (this.line.scrollWidth <= this.line.clientWidth) return;
    }
  }

  /** Which buttons the line shows; the rest are hidden. */
  private acts(...on: HTMLButtonElement[]): void {
    for (const b of [this.all, this.retry, this.review, this.later]) b.hidden = !on.includes(b);
    this.fit();
  }

  private draw(): void {
    const offers = this.shown();
    window.clearTimeout(this.doneTimer);
    // Later means later, even for moves still finishing in the background.
    if (this.closed) {
      this.el.hidden = true;
      this.shut();
      return;
    }
    // Nothing left but what failed (and nothing still running): say so,
    // with Try again and Dismiss; Review lists each failure.
    const left = offers.filter((o) => !this.failed.has(key(o)));
    if (!left.length && this.failed.size && !this.running.size) {
      this.el.hidden = false;
      this.el.classList.remove("done");
      this.el.classList.add("failed");
      // Tucked failures are counted apart, never named.
      const ft = [...this.failedOffers.values()].filter((o) => o.tucked).length;
      const n = this.failed.size;
      const of = ft ? (ft === n ? ` (${ft === 1 ? "tucked" : "all tucked"})` : ` (${ft} tucked)`) : "";
      this.setLine(`${n} did not come back${of}`, `${n} failed${of}`, `${n} failed`);
      const named = [...this.failed].filter(([k]) => !this.failedOffers.get(k)?.tucked).map(([, why]) => why);
      this.line.title = [...named, ...(ft ? [ft === 1 ? "1 tucked session could not restart" : `${ft} tucked sessions could not restart`] : [])].join("\n");
      this.later.textContent = "Dismiss";
      this.later.title = "Hide this until the app starts again";
      const retry = this.retryable().length;
      this.retry.textContent = retry > 1 ? "Try all again" : "Try again";
      this.acts(...(retry ? [this.retry] : []), ...(this.rows().length ? [this.review] : []), this.later);
      this.drawList();
      return;
    }
    this.later.textContent = "Later";
    this.later.title = "Hide until the app starts again";
    if (!offers.length && this.running.size) {
      // Trying again one the backend no longer lists: wait for its answer.
      this.setLine("Trying again…", "Trying again…");
      this.line.title = "";
      this.acts(...(this.rows().length ? [this.review] : []));
      this.drawList();
      return;
    }
    if (!offers.length) {
      // Nothing left: a clean run shows briefly, then the banner goes. With
      // nothing said, it goes at once.
      // Done means something moved this run (the tally), not that a message
      // is left over: dismissing every offer with × moves nothing and hides.
      this.shut();
      if (!this.moved.size || this.el.hidden) {
        this.reset();
        this.el.hidden = true;
        return;
      }
      this.el.classList.remove("failed");
      this.el.classList.add("done");
      // One line for the whole run: "8 restarted".
      const run = [...this.moved].map(([v, n]) => `${n} ${v}`).join(" · ");
      this.setLine(run, run);
      this.line.title = "";
      this.acts();
      this.doneTimer = window.setTimeout(() => {
        this.reset();
        this.el.hidden = true;
      }, DONE_MS);
      return;
    }
    this.el.hidden = false;
    this.el.classList.remove("done", "failed");
    // The short form still says the tucked ones stay tucked.
    const nt = offers.filter((o) => o.tucked).length;
    const stay = nt === 1 ? "stays" : "stay";
    if (nt === offers.length) this.setLine(summary(offers, true), `${nt} tucked stopped, ${stay} tucked`, `${nt} tucked stopped`);
    else if (nt) this.setLine(summary(offers, true), `${offers.length - nt} stopped · ${nt} tucked, ${stay} tucked`, `${offers.length - nt} stopped · ${nt} tucked`, `${offers.length - nt} + ${nt} tucked`);
    else this.setLine(summary(offers, true), `${offers.length} stopped`);
    this.line.title = summary(offers);
    const idle = this.idle();
    // Review only when it has rows: all tucked lists none.
    this.acts(...(idle.length ? [this.all] : []), ...(this.rows().length ? [this.review] : []), this.later);
    if (idle.length) {
      const same = idle.every((o) => verb(o) === verb(idle[0]));
      const v = same ? verb(idle[0]) : "Do";
      this.all.textContent = idle.length === 1 ? v : same ? `${v} all` : "Do all";
      const hid = idle.filter((o) => o.tucked).length;
      this.all.title =
        (idle.length === offers.length ? `${v} all ${idle.length}` : `${v} the ${idle.length} idle: ${offers.length - idle.length} busy or failed wait in Review`) +
        (hid ? ` (${hid} tucked, kept hidden)` : "");
    }
    this.fit();
    this.drawList();
  }

  /** The popover's rows, drawn again in place; the focus stays on its row. */
  private drawList(): void {
    if (!this.open || this.el.hidden) {
      this.pop.hidden = true;
      return;
    }
    const had = (document.activeElement as HTMLElement | null)?.closest?.<HTMLElement>(".migrate-row")?.dataset.key;
    const rows = this.rows();
    const fails = rows.filter((o) => this.failed.has(key(o))).length;
    this.popHead.textContent = fails && fails === rows.length ? (fails === 1 ? "1 did not come back" : `${fails} did not come back`) : summary(this.shown().filter((o) => !this.failed.has(key(o)))) + (fails ? ` · ${fails} did not come back` : "");
    // A row's state shows only where they differ (a busy one among idle
    // ones): ten rows of "idle" say nothing.
    const said = rows.map((o) => STATE[o.state] ?? o.state);
    const alike = said.every((t) => t === said[0]);
    this.list.replaceChildren(...rows.map((o, i) => this.row(o, !alike || o.busy ? said[i] : "")));
    this.pop.hidden = false;
    this.place();
    if (had) {
      const again = this.list.querySelector<HTMLElement>(`.migrate-row[data-key="${CSS.escape(had)}"] .migrate-go`) ?? this.list.querySelector<HTMLElement>(".migrate-go");
      again?.focus({ preventScroll: true });
    }
  }

  /** Beside the rail, level with the banner, over the terminal: the rail
   *  stays in view, so the card that needs you is never covered. Where the
   *  window is too narrow for that, under the banner instead. The list is
   *  cut on whole rows to fit the window. */
  private place(): void {
    const r = this.el.getBoundingClientRect();
    const board = this.el.closest(".dock-board");
    const rail = board ? board.getBoundingClientRect() : null;
    // Wide enough for a failure's reason beside its name.
    const want = this.failed.size ? 560 : 420;
    // Beside only a rail that is there and measured; else under the banner.
    const beside = !!rail && rail.width > 0 && window.innerWidth - rail.right - 16 >= Math.min(want, 360);
    const left = beside && rail ? rail.right + 8 : r.left;
    const top = beside ? r.top : r.bottom + 4;
    const w = Math.min(beside ? want : Math.max(r.width, want), window.innerWidth - left - 8);
    this.pop.style.left = `${Math.round(left)}px`;
    this.pop.style.top = `${Math.round(top)}px`;
    this.pop.style.width = `${Math.round(w)}px`;
    const room = window.innerHeight - top - 16 - this.popHead.offsetHeight - (this.say.hidden ? 0 : this.say.offsetHeight) - 16;
    // A list that cannot show every row gives up the "+N more" line's room.
    const n = this.list.children.length;
    const cut = n > Math.min(MAX_ROWS, Math.floor(room / ROW_H));
    const fit = Math.max(2, Math.min(MAX_ROWS, Math.floor((room - (cut ? MORE_H + 4 : 0)) / ROW_H)));
    this.list.style.maxHeight = `${fit * ROW_H}px`;
    this.fade();
  }

  /** The list's foot fades while more rows wait below it, and a muted line
   *  under it counts them; at the bottom both go. */
  private fade(): void {
    const l = this.list;
    const foot = l.scrollTop + l.clientHeight;
    const below = [...l.children].filter((c) => (c as HTMLElement).offsetTop - l.offsetTop + ROW_H / 2 > foot).length;
    l.classList.toggle("more", below > 0);
    this.more.hidden = below === 0;
    this.more.textContent = below ? `+${below} more` : "";
  }

  /** ↑ and ↓ walk the rows; Enter and Space act on the one in focus. */
  private key(e: KeyboardEvent): void {
    const row = (e.target as HTMLElement).closest<HTMLElement>(".migrate-go");
    if (!row || e.target !== row) return;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      const all = [...this.list.querySelectorAll<HTMLElement>(".migrate-go")];
      const at = all.indexOf(row) + (e.key === "ArrowDown" ? 1 : -1);
      all[Math.max(0, Math.min(all.length - 1, at))]?.focus();
    } else if (e.key === "Enter" || e.key === " ") {
      e.preventDefault();
      row.click();
    }
  }

  private row(o: Offer, said: string): HTMLElement {
    const k = key(o);
    const bad = this.failed.get(k);
    // A list item holding two controls side by side: the row's action (the
    // name, its state and a quiet hint, all one target) and the ×. Never a
    // button inside a button.
    const row = el("div", `migrate-row${bad ? " bad" : ""}`);
    row.dataset.key = k;
    row.setAttribute("role", "listitem");
    const r = el("div", "migrate-go");
    r.setAttribute("role", "button");
    r.tabIndex = 0;
    row.append(r);
    const name = el("b", "", nameOf(o));
    name.title = o.cwd;
    r.append(name);
    // What the row does, said quietly at its right edge: on hover or focus
    // for a ready one, always for a failure or a wait.
    let hint = verb(o).toLowerCase();
    let act: (() => void) | null = () => void this.apply(o);
    let always = false;
    if (bad) {
      // One failure a line: its reason, cut to the row (whole in the tooltip).
      const why = el("span", "migrate-why", bad.slice(nameOf(o).length + 2) || bad);
      why.title = bad;
      r.append(why);
      hint = "try again";
      always = true;
    } else {
      if (said) r.append(el("span", `migrate-state${o.busy ? " busy" : ""}`, said));
    }
    if (this.running.has(k)) {
      hint = "restarting…";
      act = null;
      always = true;
    } else if (!bad && o.busy && this.queued.has(k)) {
      hint = "moves when idle";
      act = null;
      always = true;
    } else if (!bad && o.busy) {
      hint = "move when idle";
      r.title = "It is busy now: it moves as soon as it goes idle";
      act = () => {
        this.queued.add(k);
        void this.refresh();
      };
    }
    r.append(el("span", `migrate-hint${always ? " on" : ""}`, hint));
    r.setAttribute("aria-label", `${nameOf(o)}: ${hint}. Delete forgets it.`);
    if (act) {
      const go = act;
      r.addEventListener("click", () => go());
    } else r.setAttribute("aria-disabled", "true");
    const no = button("×", "migrate-no");
    no.title = "Don't restart it, and forget it";
    no.setAttribute("aria-label", no.title);
    no.addEventListener("click", () => void this.decline(o));
    // One Tab stop a row: the row's action. Delete or Backspace on it does
    // what × does, so the keyboard can forget a session too.
    no.tabIndex = -1;
    r.setAttribute("aria-keyshortcuts", "Delete");
    // What a click does is the row's own hint (restart, move, bring back, try
    // again…), so the tooltip says that rather than a fixed verb.
    if (!r.title) r.title = act ? `Enter or a click: ${hint} · Delete forgets it` : "Delete forgets it";
    r.addEventListener("keydown", (e) => {
      if ((e.key === "Delete" || e.key === "Backspace") && !e.metaKey && !e.ctrlKey && !e.altKey) {
        e.preventDefault();
        void this.decline(o);
      }
    });
    row.append(no);
    return row;
  }

  /** Workspaces of tucked sessions this banner restarted, and when. */
  private backTucked = new Map<string, number>();

  /**
   * Whether `ws` is a tucked session this banner restarted in the last
   * minute: its tile can reach the Dock before the views frame says it is
   * tucked, and the Dock must not pick it in between.
   */
  restartedTucked(ws: string): boolean {
    const at = this.backTucked.get(ws);
    return at !== undefined && Date.now() - at < 60_000;
  }

  private async apply(o: Offer): Promise<void> {
    const k = key(o);
    if (this.running.has(k)) return;
    this.running.add(k);
    this.draw();
    try {
      await invoke<string>("migrate_apply", { kind: o.kind, pane: o.pane });
      if (o.tucked && o.ws) this.backTucked.set(o.ws, Date.now());
      // The run's line says which came back still tucked: "2 restarted · 1 still tucked".
      const v = o.tucked ? "still tucked" : "restarted";
      this.moved.set(v, (this.moved.get(v) ?? 0) + 1);
      this.failed.delete(k);
      this.failedOffers.delete(k);
      this.queued.delete(k);
    } catch (e) {
      // Busy again (it started a turn): back in the queue.
      if (String(e).includes("busy")) this.queued.add(k);
      else {
        const name = nameOf(o);
        // Its name leads the line once; the error need not say it again.
        // Only the title as a whole word, never inside another word or a
        // path, and never a title too short to tell apart ("a").
        const esc = o.title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        const why = o.title.length >= 3 ? String(e).replace(new RegExp(`(?<![\\w./-])${esc}(?![\\w./-])`, "g"), "it") : String(e);
        // A tucked one is never named, here either (the error can carry
        // its worktree's path): only that one tucked session failed.
        this.failed.set(k, o.tucked ? "a tucked session could not restart" : `${name}: ${why}`);
        this.failedOffers.set(k, o);
      }
    } finally {
      this.running.delete(k);
    }
    await this.refresh();
  }

  private async decline(o: Offer): Promise<void> {
    this.skipped.add(key(o));
    this.queued.delete(key(o));
    // Given up on: its failure no longer needs saying.
    this.failed.delete(key(o));
    this.failedOffers.delete(key(o));
    try {
      await invoke("migrate_forget", { pane: o.pane });
    } catch (e) {
      this.tell(String(e));
    }


    this.draw();
  }

  /** A word under the list: what went wrong forgetting one. */
  private tell(text: string): void {
    this.say.textContent = text;
    this.say.hidden = false;
  }
}
