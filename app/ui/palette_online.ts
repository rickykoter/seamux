// The places down ⌘K's side: its own sessions, then GitHub, Notion, Google
// Drive, Slack and artifacts, as the chat's @ menu lists them. This is all
// but the sessions, which are palette.ts's. A page found opens in the
// browser. The searches, and what each costs, are chat_online.ts's, shared
// with the @ menu: only a press sends the words.
import { invoke, own } from "./chat_transport";
import { isOnline, ONLINE, ONLINE_Q_MAX, PLACES, type Online, type Row, type Section } from "./chat_files_model";
import {
  answerOf, askOf, hear, hubCount, hubRepos, hubSections, lookSigned, needHub, needsSignIn, onlineCount, onlineSections, outNow, pressOf, readLocal, searchHub, searchOnline, signIn, stopOut,
  type Ask,
} from "./chat_online";
import { askLook, askParts, askRow, el, pageLook, pageRow, placeButton, saysAsk, sectionBox, tick, type Ticks } from "./chat_online_view";
import { PaletteLookout } from "./palette_lookout";

export type PalPlace = "sessions" | "github" | Online;
const HERE = PLACES.filter((p): p is (typeof PLACES)[number] & { id: PalPlace } => p.id === "sessions" || p.id === "github" || isOnline(p.id));
/** No chat's folder: GitHub lists the repos last used first. */
const CWD = "";
/** The list and the look sit side by side from this wide, and the places go
 *  in a row on top below this. */
const BESIDE = 560;
const RAIL_FROM = 560;

const ASKS: Record<PalPlace, string> = {
  sessions: "Search sessions: name, branch, topic, plan, question",
  github: "Search GitHub: number, title, repo, author, branch, commit",
  notion: "Search Notion", drive: "Search Google Drive", slack: "Search Slack messages", artifact: "Search your artifacts",
};

const idOf = (r: Row): string => (r.k === "page" ? `${r.r.kind}:${r.r.id}` : "ask");

export class PalettePlaces {
  /** The places and what the one shown has; palette.ts puts `sessions` in it. */
  readonly el = el("div", "at-menu places pal");
  place: PalPlace = "sessions";
  private rail = el("div", "at-rail");
  private body = el("div", "at-body");
  private pane = el("div", "at-ask");
  private list = el("div", "at-list");
  private look = el("div", "at-look");
  private said = el("div", "at-said");
  private lookout = new PaletteLookout({
    go: (key) => {
      this.host.close();
      window.dispatchEvent(new CustomEvent("seamux:lookout-open", { detail: { key } }));
    },
    news: () => {
      this.host.keys();
      this.tell();
    },
  });
  private places: { id: PalPlace; b: HTMLButtonElement; n: HTMLElement }[] = [];
  private secs: Section[] = [];
  private rows: Row[] = [];
  private at = 0;
  private sessions: HTMLElement;
  /** How many sessions match, as its count says it. */
  private found = "";
  /** The person moved off the first row: it stays picked as others come in. */
  private moved = false;
  private busy = false;
  private error = "";
  private ticks: Ticks | null = null;
  /** Each opening and change of place: an answer for an older one is dropped. */
  private turn = 0;

  constructor(
    private input: HTMLInputElement,
    sessions: HTMLElement,
    private host: { close(): void; redraw(): void; keys(): void; say(m: string): void },
  ) {
    this.rail.setAttribute("role", "group");
    this.rail.setAttribute("aria-label", "Where to search");
    for (const p of HERE) {
      if (p.id === "github") this.rail.append(el("hr", "at-line"));
      const title = p.id === "sessions" ? "Your open and hidden sessions, and notifications" : p.title;
      const { b, n } = placeButton({ ...p, title }, () => this.go(p.id));
      this.rail.append(b);
      this.places.push({ id: p.id, b, n });
    }
    this.list.id = "search-online";
    this.list.setAttribute("role", "listbox");
    this.look.setAttribute("aria-hidden", "true");
    this.said.setAttribute("role", "status");
    this.body.append(this.pane, this.list, this.look);
    this.sessions = sessions;
    const mid = el("div", "at-mid");
    mid.append(this.rail, sessions, this.body);
    this.el.append(mid, this.said);
    // A row or a place takes a click without the box losing focus.
    for (const e of [this.rail, this.body]) e.addEventListener("mousedown", (ev) => ev.preventDefault());
    hear((n) => {
      if (!this.shown()) return;
      if (n === "clock") tick(this.ticks);
      else if (this.place === "sessions") this.drawRail();
      else if (!this.busy) this.host.redraw();
    });
    // Back from signing in, perhaps.
    window.addEventListener("focus", () => this.shown() && isOnline(this.place) && needsSignIn(this.place) && void lookSigned(true));
    new ResizeObserver(() => this.shown() && this.fit()).observe(this.el);
  }

  private shown = () => this.el.getClientRects().length > 0;
  get online(): boolean { return this.place !== "sessions"; }
  private get q(): string { return this.input.value.slice(0, ONLINE_Q_MAX); }

  /** Opened afresh, on the sessions. */
  start(): void {
    this.lookout.forget();
    this.set("sessions");
  }

  /** Closed: a search nobody sees any more sends nothing more. */
  stop(): void {
    this.turn++;
    this.lookout.forget();
    stopOut(this);
  }

  /** Show place `p` for the words as they are. */
  go(p: PalPlace): void {
    if (p !== this.place) this.set(p);
    this.input.focus();
    this.host.redraw();
  }

  private set(p: PalPlace): void {
    this.place = p;
    this.lookout.of(null);
    const mine = ++this.turn;
    Object.assign(this, { secs: [], rows: [], at: 0, moved: false, error: "", busy: false });
    this.input.placeholder = ASKS[p];
    this.input.setAttribute("aria-label", ASKS[p].split(":")[0]);
    this.input.setAttribute("aria-controls", p === "sessions" ? "search-list" : this.list.id);
    this.input.removeAttribute("aria-activedescendant");
    this.sessions.hidden = p !== "sessions";
    this.body.hidden = p === "sessions";
    this.places.find((x) => x.id === p)?.b.scrollIntoView({ block: "nearest", inline: "nearest" });
    if (p === "sessions") return;
    void this.load(p, mine);
  }

  /** Have what `p` lists for free: none of the person's words are sent. */
  private async load(p: PalPlace, mine: number): Promise<void> {
    this.busy = true;
    if (isOnline(p)) void lookSigned();
    const error = p === "github" ? await needHub(CWD) : p === "artifact" ? await readLocal(this.host.say).then(() => "") : "";
    if (mine !== this.turn) return;
    this.busy = false;
    this.error = error;
    this.host.redraw();
  }

  /** The words changed. */
  typed(): void {
    this.at = 0;
    this.moved = false;
    // What is on this Mac is counted beside the sessions; GitHub's once read.
    if (this.q.trim()) void readLocal(this.host.say).then(() => this.shown() && this.drawRail());
    if (this.place !== "github" || this.busy) return;
    // A read that failed is tried again; else an old list is made new.
    if (this.error) void this.load("github", ++this.turn);
    else void needHub(CWD);
  }

  /** `n` sessions match what is typed. */
  count(n: number): void {
    this.found = this.q.trim() ? String(n) : "";
    this.drawRail();
  }

  private drawRail(): void {
    for (const p of this.places) {
      p.b.setAttribute("aria-pressed", String(p.id === this.place));
      if (isOnline(p.id)) p.b.classList.toggle("out", outNow()?.place === p.id);
      p.n.textContent = p.id === "sessions" ? this.found : p.id === "github" ? hubCount(CWD, this.q) : onlineCount(p.id, this.q);
    }
  }

  private ask(): Ask | null {
    return isOnline(this.place) && !this.busy ? askOf(this.place, this.q, !!this.rows.length) : null;
  }

  private search = (wide: boolean): void => {
    if (isOnline(this.place) && searchOnline(this, this.place, this.q, wide, this.host.say)) this.fresh();
  };
  private searchHub(): void {
    if (searchHub(CWD, this.q)) this.fresh();
  }
  /** A search began: what it finds comes first, and is what Enter means then. */
  private fresh(): void {
    this.moved = false;
    this.at = 0;
    this.host.redraw();
  }
  private halt = (): void => {
    stopOut();
    this.host.redraw();
  };
  private toSignIn = (): void => signIn(this.host.say);

  /** Draw the place shown; palette.ts draws the sessions itself. */
  draw(): void {
    this.drawRail();
    if (!this.online) return;
    const { place, q } = this;
    const keep = this.moved ? this.rows[this.at] : undefined;
    this.secs = this.busy || this.error ? [] : isOnline(place) ? onlineSections(place, q) : hubSections(CWD, q);
    this.rows = this.secs.flatMap((s) => s.rows);
    this.at = keep ? Math.max(0, this.rows.findIndex((r) => idOf(r) === idOf(keep))) : 0;
    const a = this.ask();
    this.pane.hidden = !a;
    this.pane.className = `at-ask ${a ?? ""}`;
    this.ticks = null;
    if (a && isOnline(place)) {
      const drawn = askParts(a, place, q, { search: this.search, halt: this.halt, signIn: this.toSignIn });
      this.pane.replaceChildren(...drawn.parts);
      this.ticks = drawn.ticks;
      tick(this.ticks);
    } else this.pane.replaceChildren();
    this.list.hidden = !!a && !this.rows.length;
    this.el.classList.toggle("both", !!a && !this.list.hidden);
    this.drawList();
    this.mark();
    this.tell();
  }

  private tell(): void {
    const a = this.ask();
    this.said.textContent = a && isOnline(this.place) ? saysAsk(a, this.place, this.pane) : [this.says(), this.lookout.says()].filter(Boolean).join(". ");
  }

  private none(): string {
    const q = this.q.trim();
    return this.busy ? (this.place === "github" ? "Reading GitHub…" : "Looking…")
      : this.error || (this.place === "github" && !hubRepos(CWD) ? "No repo in your code folder is on GitHub" : q ? `Nothing recent on GitHub matches “${q}”` : "No pull requests, issues, branches or commits here yet");
  }

  private says(): string {
    const n = this.rows.filter((r) => r.k === "page").length;
    return n ? [`${n} listed`, ...this.secs.flatMap((s) => (s.note ? [s.note] : []))].join(". ") : this.rows.length ? this.rows.map((r) => (r.k === "ask" ? r.title : "")).join("") : this.none();
  }

  private drawList(): void {
    const { place, q } = this;
    this.list.setAttribute("aria-label", place === "github" ? "Pull requests, issues, branches and commits" : place === "artifact" ? "Artifacts" : `Results from ${ONLINE[place as Online]}`);
    let i = 0;
    const parts: Node[] = this.secs.map((s) => {
      const rows: Node[] = [];
      for (const r of s.rows) {
        const n = i++;
        const row = el("div", "at-row");
        row.id = `pal-${n}`;
        row.setAttribute("role", "option");
        if (r.k === "page") row.append(...pageRow(r.r, q));
        else if (r.k === "ask") row.append(...askRow(r));
        row.title = r.k === "page" ? r.r.title : r.k === "ask" ? r.title : "";
        // Moved, not just under a resting pointer as the list scrolls.
        row.addEventListener("mousemove", () => this.at !== n && this.pick(n, false));
        row.addEventListener("click", (e) => this.take(n, e.altKey));
        rows.push(row);
      }
      return sectionBox(s, rows, () => this.search(isOnline(place) && !!answerOf(place, q)?.wide));
    });
    const was = this.list.scrollTop;
    this.list.replaceChildren(...(parts.length ? parts : [el("div", "at-none", this.none())]));
    this.list.scrollTop = this.moved ? was : 0;
  }

  private pick(n: number, scroll = true): void {
    this.at = n;
    this.moved = true;
    this.mark(scroll);
    // Not drawn again: the row under the pointer may be half clicked.
    this.host.keys();
  }

  /** The picked row, marked and in view, with its look. */
  private mark(scroll = true): void {
    this.list.querySelectorAll<HTMLElement>(".at-row").forEach((r, i) => {
      r.classList.toggle("on", i === this.at);
      r.setAttribute("aria-selected", String(i === this.at));
    });
    if (this.rows.length) this.input.setAttribute("aria-activedescendant", `pal-${this.at}`);
    else this.input.removeAttribute("aria-activedescendant");
    if (scroll && this.at > 0) this.list.querySelector(".on")?.scrollIntoView({ block: "nearest" });
    const r = this.rows[this.at];
    const i = this.at;
    this.look.replaceChildren(...(r?.k === "page" ? pageLook(r.r, this.q, "↵", () => this.take(i)) : r?.k === "ask" ? askLook(r, false) : []));
    this.look.append(...this.lookout.of(r?.k === "page" ? r.r : null));
    this.look.scrollTop = 0;
    this.fit();
  }

  private fit(): void {
    this.el.classList.toggle("row", this.el.clientWidth < RAIL_FROM);
    this.el.classList.toggle("beside", this.body.clientWidth >= BESIDE);
    this.el.classList.toggle("looks", !!this.rows.length);
  }

  /** Open page `i` in the browser, or make the search row `i` is. `stay`
   *  keeps ⌘K open, to open another. */
  private take(i: number, stay = false): void {
    const r = this.rows[i];
    if (r?.k === "ask") return r.free ? this.searchHub() : this.search(!!r.wide);
    if (r?.k !== "page") return;
    void invoke("open_url", { url: r.r.url }).then(() => !stay && this.host.close(), (e) => this.host.say(`Couldn't open it: ${e}`));
  }

  /** What the keys do now, for the line at the foot. */
  keys(): [string, string][] {
    const a = this.ask();
    const r = this.rows[this.at];
    const keys: [string, string][] = [];
    if (isOnline(this.place) && pressOf(a, this.place, this.q)) keys.push(["↵", a === "signin" ? "open the settings" : a === "failed" ? "try again" : "search"]);
    else if (r?.k === "ask") keys.push(["↵", "search"]);
    else if (r) keys.push(["↵", "open in browser"], ["⌥↵", "open and stay here"]);
    const look = r?.k === "page" && this.lookout.press(r.r);
    if (look) keys.push(["⌘↵", look]);
    keys.push(["⇥", "next place"], ["esc", a === "out" ? "stop" : "close"]);
    return keys;
  }

  /** A key in the box: true when it was this one's. */
  key(e: KeyboardEvent): boolean {
    if (!own() || e.isComposing) return false;
    if (e.key === "Tab" && !e.metaKey && !e.ctrlKey && !e.altKey) {
      const i = HERE.findIndex((p) => p.id === this.place);
      this.go(HERE[(i + (e.shiftKey ? -1 : 1) + HERE.length) % HERE.length].id);
      return true;
    }
    if (!this.online) return false;
    const n = this.rows.length;
    if (e.key === "Escape") {
      if (this.ask() !== "out") return false;
      this.halt();
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (n) this.pick(Math.max(0, Math.min(n - 1, this.at + (e.key === "ArrowDown" ? 1 : -1))));
    } else if (e.key === "Enter") {
      const mod = e.metaKey || e.ctrlKey;
      const a = this.ask();
      // One press, one search: a key held down sends nothing more.
      if (e.repeat || e.shiftKey) return true;
      if (a && !n) {
        const p = !e.altKey && isOnline(this.place) ? pressOf(a, this.place, this.q, mod) : null;
        if (p === "signin") this.toSignIn();
        else if (p) this.search(p.wide);
      } else if (!mod) this.take(this.at, e.altKey);
      else if (!e.altKey) {
        const r = this.rows[this.at];
        if (r?.k === "page") this.lookout.act(r.r);
      }
    } else return false;
    return true;
  }
}
