import { invoke } from "@tauri-apps/api/core";
import { say } from "./tuck";
import { isWindowHidden } from "./seen";
import {
  ago, addSaid, recent, addsLine, descLine, failingLine, fedCounts, feedLabel, itemMeta, KIND_WORD, mediaLine, pick, pills,
  sections, verdictLine, findVoyage, publishAsk, livingLine, keepLine, syncedSaid, approveCard, sessionLine, SESSION_OFF, notionAt, notionLine, notionTrouble, notionSession, notionAsk, type NotionPreview, type NotionVoyage, type Place, type SyncSession, feedLine, blockedNote, pullLine, wantsPull, pulledSaid, replyBlocked, threadTags, type PublishPreview, type Thread, type Item, type Listed, type SectionId, type Shown,
} from "./voyages_model";

// The Voyages tab (⌘2): named groups of what sessions made, across sessions
// and workspaces, kept on this machine (crew-store's voyages; plan voyages).
// A rail of voyages on the left, the picked one in the middle by section
// (Charts and artifacts, Plans and reviews, Scenarios with each plan's
// verdicts), and a side rail with its feeds and adds and its export.
// An item opens the way its Wake row does (wake_open), in the Dock.

const PLACES: Place[] = ["claude", "notion"];
/** Each place's commands for its session. */
const SESSION: Record<Place, { state: string; answer: string }> = {
  claude: { state: "voyage_session_state", answer: "voyage_session_answer" },
  notion: { state: "notion_session_state", answer: "notion_session_answer" },
};
/** What comes before a control's key (data-fk) in each place's card. */
const CARD: Record<Place, string> = { claude: "k", notion: "nk" };

const SVG = "http://www.w3.org/2000/svg";
/** How long a new Approve card keeps Approve off: it can open under a pointer
 *  that just pressed something else, and a second click must not approve. */
const SETTLE = 500;
/** How often the open voyage is read while the tab shows: its feeds bring new rows in. */
const EVERY = 15_000;

function h<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

function btn(cls: string, text: string, fn: () => void, title = ""): HTMLButtonElement {
  const b = h("button", cls, text);
  b.type = "button";
  if (title) b.title = title;
  b.addEventListener("click", fn);
  return b;
}

/** A row the picker can add: a Wake row of a kind a voyage holds. */
export type AddRow = { id: number; title: string; kind: string; session_id: string };

let picker: HTMLElement | null = null;
let pickerAway: ((e: PointerEvent) => void) | null = null;
let pickSeq = 0;

/** Close the open picker, giving focus back to what opened it. */
function closePicker(back?: HTMLElement | null): void {
  picker?.remove();
  picker = null;
  if (pickerAway) document.removeEventListener("pointerdown", pickerAway, true);
  pickerAway = null;
  back?.focus();
}

/** Undo an add: forget a new item, remove one that came back. */
async function unadd(slug: string, title: string, a: { item: { id: number }; restored: boolean }): Promise<void> {
  try {
    await invoke("voyage_unadd", { slug, itemId: a.item.id, restored: a.restored });
    say(`Undone: not in ${title}`);
  } catch (e) {
    say(`Couldn't undo: ${String(e)}`, undefined, true);
  }
}

/** Add `row` to a voyage the person picks: recent voyages first, then New
 *  voyage from this session (fed from the row's session when it has one).
 *  The add records `source` and shows Undo. The picker sits by `at` and
 *  gives focus back to it when it closes. */
export async function pickVoyage(row: AddRow, source: "wake" | "tab", at?: HTMLElement | null): Promise<void> {
  closePicker();
  // A second call while this one reads the list wins; this one drops out.
  const mine = ++pickSeq;
  // Focus goes back where it was (the Wake's list for ⇧V), else to the opener.
  const had = document.activeElement;
  const back = had instanceof HTMLElement && had !== document.body ? had : at;
  let list: Listed[] = [];
  try {
    list = await invoke<Listed[]>("voyage_list");
  } catch (e) {
    return say(`Voyages can't be read: ${String(e)}`, undefined, true);
  }
  if (mine !== pickSeq) return;
  closePicker();
  const box = h("div", "vy-pick");
  box.setAttribute("role", "dialog");
  box.setAttribute("aria-label", `Add ${row.title} to a voyage`);
  const head = h("div", "vy-pick-h", `Add ${row.title} to a voyage`);
  head.title = row.title;
  box.append(head);
  const done = () => closePicker(back?.isConnected ? back : at);
  const add = async (slug: string, title: string) => {
    done();
    try {
      const a = await invoke<{ item: { id: number }; new: boolean; restored: boolean }>("voyage_add", { slug, rowId: row.id, source });
      const said = addSaid(title, a);
      say(said.text, said.undo ? { label: "Undo", run: () => void unadd(slug, title, a) } : undefined);
    } catch (e) {
      say(`Not added: ${String(e)}`, undefined, true);
    }
  };
  const ul = h("ul", "vy-pick-list");
  // What Enter adds to: the exact name, else the only voyage the typing found.
  let only: Listed | null = null;
  // The most recent voyages; typing finds any voyage by name, the older ones too.
  const fill = (q: string) => {
    const n = q.trim().toLowerCase();
    const shown = n ? list.filter((v) => v.title.toLowerCase().includes(n) || v.slug.includes(n)).slice(0, 8) : recent(list);
    only = n && shown.length === 1 ? shown[0] : null;
    ul.replaceChildren(...shown.map((v) => {
      const li = h("li");
      // The one voyage the typing found is what Enter adds to: it shows so.
      const b = btn(`vy-pick-v${only === v ? " on" : ""}`, "", () => void add(v.slug, v.title));
      b.append(icon("voyage"), h("span", "vy-v-name", v.title), h("small", "vy-v-n", String(v.items)));
      li.append(b);
      return li;
    }));
    ul.hidden = shown.length === 0;
  };
  fill("");
  if (list.length) box.append(ul);
  // Find a voyage, or name a new one, then Enter: a name that is already a voyage adds to it.
  const form = h("form", "vy-pick-new");
  const input = h("input", "vy-input");
  input.type = "text";
  input.placeholder = list.length ? "Find a voyage or name a new one" : "Name a new voyage";
  input.setAttribute("aria-label", input.placeholder);
  const make = h("button", "vy-btn vy-pri", "Make");
  make.type = "submit";
  // When the typing found one voyage by part of its name, a new one by the
  // whole typed name is still one press away.
  const alt = btn("vy-btn", "", () => makeNew(input.value.trim()));
  alt.hidden = true;
  form.append(input, alt, make);
  const note = h("p", "vy-pick-note", row.session_id ? "A new voyage is also fed from this session: what it makes later joins too." : "");
  const err = h("p", "vy-bad vy-pick-err", "Type a name first.");
  err.id = "vy-pick-err";
  err.setAttribute("role", "alert");
  err.hidden = true;
  input.setAttribute("aria-describedby", err.id);
  note.hidden = !row.session_id;
  input.addEventListener("input", () => {
    fill(input.value);
    input.removeAttribute("aria-invalid");
    err.hidden = true;
    const hit = findVoyage(list, input.value) ?? only;
    const t = input.value.trim();
    make.textContent = hit ? `Add to ${hit.title}` : t ? `Make "${t}"` : "Make";
    const exact = findVoyage(list, input.value);
    alt.hidden = !(only && !exact);
    alt.textContent = `Make "${t}"`;
    note.hidden = !!hit || !row.session_id;
  });
  form.addEventListener("submit", (e) => {
    e.preventDefault();
    const title = input.value.trim();
    if (!title) {
      input.setAttribute("aria-invalid", "true");
      err.hidden = false;
      return input.focus();
    }
    const hit = findVoyage(list, title) ?? only;
    if (hit) return void add(hit.slug, hit.title);
    makeNew(title);
  });
  function makeNew(title: string) {
    done();
    void (async () => {
      try {
        const fed = row.session_id ? { feedKind: "session", feedValue: row.session_id } : {};
        const v = await invoke<Shown>("voyage_new", { title, ...fed });
        let a: { item: { id: number } };
        try {
          a = await invoke<{ item: { id: number } }>("voyage_add", { slug: v.slug, rowId: row.id, source });
        } catch (e) {
          // Made for this row alone: without it the voyage goes too.
          await invoke("voyage_unmake", { slug: v.slug, ...fed }).catch(() => undefined);
          throw e;
        }
        say(`Made ${v.title} with ${row.title}${row.session_id ? ", fed from this session" : ""}`, {
          label: "Undo",
          run: () => void invoke("voyage_unmake", { slug: v.slug, itemId: a.item.id, ...fed }).then(() => say(`Undone: ${v.title} is gone`), (e) => say(`Couldn't undo: ${String(e)}`, undefined, true)),
        });
      } catch (e) {
        say(`No voyage made: ${String(e)}`, undefined, true);
      }
    })();
  }
  box.append(form, err, note);
  // Up and Down move through the choices; Esc closes; a click outside closes.
  box.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      return done();
    }
    // Typing on a listed voyage goes to the find field.
    if (e.key.length === 1 && e.key !== " " && !e.metaKey && !e.ctrlKey && !e.altKey && document.activeElement !== input) {
      input.focus();
      return;
    }
    if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
    const stops = [...box.querySelectorAll<HTMLElement>(".vy-pick-v, .vy-input")];
    const i = stops.indexOf(document.activeElement as HTMLElement);
    const j = Math.max(0, Math.min(stops.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)));
    e.preventDefault();
    e.stopPropagation();
    stops[j]?.focus();
  });
  // Tab out of the picker closes it, as a click elsewhere does.
  box.addEventListener("focusout", (e) => {
    const to = e.relatedTarget as Node | null;
    if (to && !box.contains(to) && picker === box) closePicker();
  });
  // A click elsewhere closes and leaves focus where that click puts it.
  pickerAway = (e: PointerEvent) => {
    if (picker && !picker.contains(e.target as Node)) closePicker();
  };
  document.addEventListener("pointerdown", pickerAway, true);
  document.body.append(box);
  picker = box;
  // By the opener when there is room, else in the window's middle.
  const r = at?.getBoundingClientRect();
  const w = box.offsetWidth, hgt = box.offsetHeight;
  // Lined up with the opener's left edge, so it stays over the column it came from.
  const left = r ? Math.min(Math.max(8, r.left), innerWidth - w - 8) : (innerWidth - w) / 2;
  const below = !r || r.bottom + hgt + 8 < innerHeight;
  const top = r ? (below ? r.bottom + 4 : Math.max(8, r.top - hgt - 4)) : (innerHeight - hgt) / 3;
  // It grows from the opener: down from under it, or up from above it.
  box.classList.toggle("up", !below);
  box.style.left = `${Math.round(left)}px`;
  box.style.top = `${Math.round(top)}px`;
  (box.querySelector<HTMLElement>(".vy-pick-v") ?? input).focus();
}

/** An error as a sentence: its first letter capitalised. */
function sentence(t: string): string {
  return t ? t[0].toUpperCase() + t.slice(1) : t;
}

/** A small drawn mark, 16 by 16: a sail for a voyage, and one per kind. */
function icon(kind: "voyage" | Item["kind"] | "pass" | "fail"): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("vy-ic", `vy-ic-${kind}`);
  const d: Record<string, string> = {
    voyage: "M8 2v9M8 2 3.5 10H8M8 3.5 12 10H8M2.5 12.5h11l-1.5 1.5h-8z",
    chart: "M2.5 2.5h11v11h-11zM2.5 6h11M6 6v7.5",
    artifact: "M4 1.5h5.5L12.5 4.5v10h-8.5zM9.5 1.5v3h3",
    plan: "M3 3.5h10M3 8h10M3 12.5h6M1.2 3.5h.1M1.2 8h.1M1.2 12.5h.1",
    review: "M2 3h12v8H6l-3 2.5V11H2z",
    pass: "M3.5 8.5 6.5 11.5 12.5 5",
    fail: "M4 4l8 8M12 4l-8 8",
  };
  const p = document.createElementNS(SVG, "path");
  p.setAttribute("d", d[kind]);
  svg.append(p);
  return svg;
}

export class VoyagesView {
  private rail = h("nav", "vy-rail");
  private main = h("main", "vy-main");
  private side = h("aside", "vy-side");
  private list: Listed[] = [];
  private shownV: Shown | null = null;
  private slug: string | null = (() => {
    try { return localStorage.getItem("voyages.open"); } catch { return null; }
  })();
  private filter: "all" | SectionId = "all";
  private shown = false;
  private timer: number | undefined;
  private reading = false;
  /** A read was asked for while one ran: run another once it ends. */
  private again = false;
  private failed = "";
  /** The list has been read once (or failed): an empty rail is then the answer, not a wait. */
  private loaded = false;
  /** A publish asked about and not yet answered: what it would send. */
  private ask: { slug: string; p: PublishPreview } | null = null;
  /** The slug a publish runs for, "" when none. */
  private sending = "";
  /** The publish preview is being read: the button says so and waits. */
  private previewing = false;
  /** The slug a Sync now runs for, "" when none. */
  private syncing = "";
  /** Each place's sync session, as last told (setSession). */
  private sessions: Record<Place, SyncSession> = { claude: SESSION_OFF, notion: SESSION_OFF };
  private get session(): SyncSession { return this.sessions.claude; }
  /** The next draw with this place's Approve card on it gives the card focus. */
  private meet: Place | null = null;
  /** The ask last drawn on each card, and when that card came into view. */
  private drawn: Record<Place, { id: string; at: number }> = { claude: { id: "", at: 0 }, notion: { id: "", at: 0 } };
  /** The open voyage in Notion, null when that can't be read. */
  private notion: NotionVoyage | null = null;
  /** The slug a send or sync to Notion runs for, "" when none. */
  private toNotion = "";
  /** What a first send to Notion would make, while its preview is open. */
  private notionAsked: { slug: string; p: NotionPreview } | null = null;
  /** An answer to the card is on its way. */
  private answering = false;
  /** The last pull's failure, kept in Came back until the next pull. */
  private pullErr: { slug: string; text: string } | null = null;
  /** The open voyage's threads from its page, as last read. */
  private threads: Thread[] = [];
  /** A pull running (by its voyage), and the voyages pulled on their own once this run. */
  private pulling: string | null = null;
  private autoPulled = new Set<string>();
  /** The ask whose quote is shown whole, by its id. */
  private wordsAll = "";
  /** The last publish's failure, kept in its box until the next try. */
  private exportErr: { slug: string; text: string } | null = null;
  /** A read other than the timer's asked since the last draw. */
  private full = false;
  /** A reply being written: its thread and text, kept across redraws. */
  private replying: { slug: string; tid: string; text: string; sending: boolean; err?: string; empty?: boolean } | null = null;

  /** main.ts: open a page of the intent server (a plan, a review, a chart's
   *  scenarios) in the Dock, beside the terminal working in `dir`. */
  onOpenPage: (p: { path: string; title: string; dir: string }) => void = () => {};
  /** main.ts: open a local web page (a chart's studio) in the Dock. */
  onOpenWeb: (url: string, dir: string) => void = () => {};
  /** The phone's page opens an item itself (true), or says why it can't. */
  onOpenItem: ((it: Item, sub: string) => boolean) | null = null;
  /** main.ts: open Connections at Notion. */
  onNotionSetup: () => void = () => {};

  constructor(private root: HTMLElement) {
    this.rail.setAttribute("aria-label", "Voyages");
    this.main.tabIndex = -1;
    root.append(this.rail, this.main, this.side);
  }

  /** main.ts: the tab was selected. Keys go to the picked voyage in the rail. */
  focusMain(): boolean {
    // Until the first read draws the rail, say no: main.ts asks again.
    const b = this.rail.querySelector<HTMLElement>(".vy-v.on") ?? (this.loaded ? this.main : null);
    if (!b) return false;
    b.focus();
    return document.activeElement === b;
  }

  setShown(on: boolean): void {
    window.clearInterval(this.timer);
    this.timer = undefined;
    this.shown = on;
    if (!on) return;
    if (!this.list.length && !this.failed) this.drawLoading();
    // The first read may still have to pick the voyage, so meetCard looks for
    // the card once it is drawn, whichever voyage that turns out to be.
    this.meet = PLACES.find((p) => this.sessions[p].state === "waiting" && (!this.slug || this.sessions[p].slug === this.slug)) ?? null;
    for (const p of PLACES) this.drawn[p].id = "";
    void this.read();
    this.timer = window.setInterval(() => {
      if (!isWindowHidden()) void this.read(true);
    }, EVERY);
  }

  /** main.ts: a place's sync session moved. A new ask on the voyage in view opens
   *  its card, with focus on Not now unless someone is typing. */
  setSession(s: SyncSession, place: Place = "claude"): void {
    const was = this.sessions[place];
    this.sessions[place] = s;
    if (s.state === was.state && s.id === was.id && s.slug === was.slug) return;
    if (s.state !== "waiting" && this.meet === place) this.meet = null;
    if (!this.shown) return;
    if (s.state === "waiting" && s.slug === this.slug && !this.editing()) this.meet = place;
    // Someone typing keeps the page as it is: a card left up meanwhile still
    // answers only its own ask (answer), and the New voyage form has no card.
    if (this.shownV && !this.editing()) {
      const had = this.focusKey();
      this.drawRail();
      this.drawSide(this.shownV);
      this.refocus(had);
      this.meetCard();
    }
    // A sync ended: when it landed, or why not, is on the voyage.
    if (was.state === "running" || was.state === "waiting") void this.read(true);
  }

  /** main.ts: open the voyage whose page waits, at its card (its banner). */
  openAsk(slug: string, place: Place | undefined = this.asks(slug)): void {
    this.meet = place ?? "claude";
    if (slug !== this.slug) this.open(slug);
    else void this.read();
  }

  /** The place whose sync of voyage `slug` waits for the person. */
  private asks(slug: string): Place | undefined {
    return PLACES.find((p) => this.sessions[p].state === "waiting" && this.sessions[p].slug === slug);
  }

  /** Focus the card's Not now, once for each time it opens. */
  private meetCard(): void {
    if (!this.meet) return;
    const no = this.side.querySelector<HTMLElement>(`[data-fk="${CARD[this.meet]}:no"]`);
    if (!no) return;
    const box = this.meet === "claude" ? ".vy-export" : ".vy-notion";
    this.meet = null;
    no.focus({ preventScroll: true });
    this.side.querySelector(box)?.scrollIntoView({ block: "nearest" });
  }

  /** The person's answer to the ask `id`, the one their card showed. */
  private async answer(id: string, allow: boolean, place: Place): Promise<void> {
    if (this.answering) return;
    // The card outlived its ask: say so, and draw what is true now.
    const now = () => this.sessions[place];
    if (now().state !== "waiting" || now().id !== id) {
      say("That ask is over", undefined, true);
      if (this.shownV) this.drawSide(this.shownV);
      return;
    }
    this.answering = true;
    try {
      const s = await invoke<SyncSession>(SESSION[place].answer, { id, allow });
      say(allow ? "Approved: syncing" : place === "claude" ? "Not now: pages wait until you press Sync now" : "Not now: Notion waits until you ask again");
      this.setSession(s, place);
    } catch (e) {
      say(sentence(String(e)), undefined, true);
      this.setSession(await invoke<SyncSession>(SESSION[place].state).catch(now), place);
    } finally {
      this.answering = false;
      // The card is gone: on to what the person can do next.
      if (this.shown && now().state !== "waiting") {
        if (place === "claude") this.refocus(allow ? "x:open" : "x:sync");
        else this.refocusNotion(allow ? "n:open" : "n:sync", "n:send");
      }
    }
  }

  /** Read the list and the open voyage, then draw. */
  /** Read and draw. `poll` marks the timer's read, which leaves the page
   *  alone while someone types; any other read (a pick, a made voyage, an
   *  action) draws it all. */
  async read(poll = false): Promise<void> {
    // One read at a time; a call made meanwhile (a voyage picked mid-read)
    // runs once this one ends, so the page never keeps an older pick's items.
    if (!poll) this.full = true;
    if (this.reading) {
      this.again = true;
      return;
    }
    this.reading = true;
    try {
      this.list = await invoke<Listed[]>("voyage_list");
      this.slug = pick(this.list, this.slug);
      const want = this.slug;
      const v = want ? await invoke<Shown>("voyage_show", { slug: want }) : null;
      const n = v ? await invoke<NotionVoyage>("notion_voyage", { slug: v.slug }).catch(() => null) : null;
      const ts = v?.hub_url ? await invoke<Thread[]>("voyage_threads", { slug: v.slug }) : [];
      // Picked another while this one was read: drop it; the next read has it.
      if (want === this.slug) {
        this.shownV = v;
        this.notion = n;
        this.threads = ts;
      } else this.again = true;
      this.failed = "";
    } catch (e) {
      this.failed = String(e);
    } finally {
      this.reading = false;
      this.loaded = true;
    }
    if (this.again) {
      this.again = false;
      return this.read(!this.full);
    }
    const full = this.full;
    this.full = false;
    if (this.shown) {
      // A poll never redraws under someone typing: the New voyage form or a
      // focused field keeps its text, caret and input method. The rail is
      // safe to redraw; the next read after they leave draws the rest.
      if (!full && this.editing()) {
        const had = this.focusKey();
        this.drawRail();
        this.refocus(had);
      } else this.draw();
    }
    // Once an export's page lands, read its comments once on its own.
    const v = this.shownV;
    if (v && this.shown && wantsPull(v) && !this.autoPulled.has(v.slug) && !this.pulling) {
      this.autoPulled.add(v.slug);
      void this.pull(v.slug, false);
    }
  }

  private open(slug: string): void {
    if (slug === this.slug) return;
    this.slug = slug;
    this.filter = "all";
    try { localStorage.setItem("voyages.open", slug); } catch { /* private mode */ }
    this.shownV = null;
    // Its page waits for an OK: the card takes focus, as it does on the tab.
    this.meet = this.asks(slug) ?? null;
    void this.read();
  }

  private drawLoading(): void {
    this.main.replaceChildren(h("p", "vy-quiet", "Reading voyages…"));
  }

  /** The focused control's key (data-fk), to focus its new copy after a redraw. */
  private focusKey(): string | undefined {
    const a = document.activeElement as HTMLElement | null;
    return a && this.root.contains(a) ? a.dataset.fk : undefined;
  }

  private refocus(key: string | undefined): void {
    if (key) this.root.querySelector<HTMLElement>(`[data-fk="${CSS.escape(key)}"]`)?.focus();
  }

  /** Whether someone is typing or choosing in a field; the Keep in sync
   *  switch is no field, and keeps its focus across a redraw. */
  private editing(): boolean {
    if (this.main.querySelector("form.vy-form")) return true;
    const a = document.activeElement;
    return !!a && (a instanceof HTMLTextAreaElement || (a instanceof HTMLInputElement && a.type !== "checkbox") || a instanceof HTMLSelectElement)
      && (this.main.contains(a) || this.side.contains(a));
  }

  private draw(): void {
    // Keep the focused control focused across a redraw: a rail button, a pill or an item.
    const had = this.focusKey();
    this.root.classList.remove("vy-none");
    this.drawRail();
    this.refocus(had);
    if (this.failed) {
      this.main.replaceChildren(h("p", "vy-quiet vy-bad", `Voyages can't be read: ${this.failed}`));
      this.side.replaceChildren();
      return;
    }
    if (!this.shownV) {
      this.drawEmpty();
      return;
    }
    this.drawMain(this.shownV);
    this.drawSide(this.shownV);
    this.refocus(had);
    this.meetCard();
  }

  private drawRail(): void {
    const head = h("div", "vy-rail-h", "Voyages");
    const nu = btn("vy-btn vy-new", "New voyage", () => this.newForm(), "A voyage of your own, fed from a workspace or a session if you like");
    nu.dataset.fk = "new";
    const ul = h("ul", "vy-list");
    for (const v of this.list) {
      const li = h("li");
      const b = btn(`vy-v${v.slug === this.slug ? " on" : ""}`, "", () => this.open(v.slug));
      b.dataset.slug = v.slug;
      b.dataset.fk = `v:${v.slug}`;
      if (v.slug === this.slug) b.setAttribute("aria-current", "true");
      const name = h("span", "vy-v-name", v.title);
      const n = h("small", "vy-v-n", String(v.items));
      n.title = `${v.items} item${v.items === 1 ? "" : "s"}${v.feeds ? `, ${v.feeds} feed${v.feeds === 1 ? "" : "s"}` : ""}`;
      b.append(icon("voyage"), name, n);
      if (this.asks(v.slug)) {
        b.classList.add("asks");
        b.append(h("span", "vy-sr", ", waits for your OK"));
      }
      li.append(b);
      ul.append(li);
    }
    // Up and Down move between voyages, as a list does.
    ul.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowDown" && e.key !== "ArrowUp") return;
      const bs = [...ul.querySelectorAll<HTMLButtonElement>(".vy-v")];
      const i = bs.indexOf(document.activeElement as HTMLButtonElement);
      const j = Math.max(0, Math.min(bs.length - 1, i + (e.key === "ArrowDown" ? 1 : -1)));
      if (bs[j]) {
        e.preventDefault();
        bs[j].focus();
        bs[j].click();
      }
    });
    this.rail.replaceChildren(head, ul, nu);
  }

  /** New voyage: a title, an about line, and an optional feed (one of the
   *  store's workspaces, or a session id). */
  private async newForm(): Promise<void> {
    let spaces: { ws: string; name: string }[] = [];
    try {
      spaces = await invoke<{ ws: string; name: string }[]>("voyage_workspaces");
    } catch { /* no workspaces: a session or nothing */ }
    const form = h("form", "vy-form");
    form.setAttribute("aria-label", "New voyage");
    const field = (label: string, el: HTMLElement) => {
      const l = h("label", "vy-field");
      l.append(h("span", "", label), el);
      return l;
    };
    const title = h("input", "vy-input");
    title.type = "text";
    title.placeholder = "e.g. Coupon codes at checkout";
    const about = h("input", "vy-input");
    about.type = "text";
    about.placeholder = "What it gathers, in a line (optional)";
    const feed = h("select", "vy-input");
    feed.append(new Option("No feed: add items by hand", ""));
    for (const w of spaces) feed.append(new Option(`Workspace ${w.name}`, `workspace:${w.ws}`));
    feed.append(new Option("A session, by its id…", "session"));
    const sess = h("input", "vy-input");
    sess.type = "text";
    sess.placeholder = "Session id";
    const sessRow = field("Session id", sess);
    const feedNote = h("p", "vy-pick-note", "What a fed workspace or session makes later joins on its own.");
    sessRow.hidden = true;
    feed.addEventListener("change", () => {
      sessRow.hidden = feed.value !== "session";
      if (!sessRow.hidden) sess.focus();
    });
    const bar = h("div", "vy-form-bar");
    const make = h("button", "vy-btn vy-pri", "Make voyage");
    make.type = "submit";
    bar.append(make, btn("vy-btn", "Cancel", () => {
      this.draw();
      this.focusMain();
    }));
    const bad = h("p", "vy-bad");
    bad.id = "vy-new-err";
    bad.setAttribute("role", "alert");
    bad.hidden = true;
    const fail = (el: HTMLInputElement, text: string) => {
      el.setAttribute("aria-invalid", "true");
      el.setAttribute("aria-describedby", bad.id);
      bad.textContent = text;
      bad.hidden = false;
      el.focus();
    };
    for (const el of [title, sess]) el.addEventListener("input", () => { el.removeAttribute("aria-invalid"); el.removeAttribute("aria-describedby"); bad.hidden = true; });
    form.append(h("h1", "vy-title", "New voyage"), field("Title", title), bad, field("About", about), field("Fed from", feed), feedNote, sessRow, bar);
    form.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.draw();
        this.focusMain();
      }
    });
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      if (make.disabled) return;
      const t = title.value.trim();
      if (!t) return fail(title, "Give the voyage a title first.");
      const [kind, value] = feed.value === "session" ? ["session", sess.value.trim()] : feed.value ? ["workspace", feed.value.slice("workspace:".length)] : ["", ""];
      if (kind === "session" && !value) return fail(sess, "Paste the session's id, or pick another feed.");
      const same = findVoyage(this.list, t);
      if (same) return fail(title, `There is already a voyage called ${same.title}. Open it from the list, or pick another title.`);
      make.disabled = true;
      make.textContent = "Making…";
      void (async () => {
        try {
          const v = await invoke<Shown>("voyage_new", { title: t, about: about.value.trim(), ...(kind ? { feedKind: kind, feedValue: value } : {}) });
          const fed = kind ? { feedKind: kind, feedValue: value } : {};
          say(`Made ${v.title}`, {
            label: "Undo",
            run: () => void invoke("voyage_unmake", { slug: v.slug, ...fed }).then(() => { say(`Undone: ${v.title} is gone`); void this.read(); }, (e) => say(`Couldn't undo: ${String(e)}`, undefined, true)),
          });
          this.slug = v.slug;
          try { localStorage.setItem("voyages.open", v.slug); } catch { /* private mode */ }
          await this.read();
          this.focusMain();
        } catch (err) {
          make.disabled = false;
          make.textContent = "Make voyage";
          say(`No voyage made: ${String(err)}`, undefined, true);
        }
      })();
    });
    this.main.replaceChildren(form);
    this.side.replaceChildren();
    // The form is where you are now: no voyage in the rail is current.
    for (const el of this.rail.querySelectorAll(".vy-v.on")) {
      el.classList.remove("on");
      el.removeAttribute("aria-current");
    }
    title.focus();
  }

  /** Take an item out; Undo puts it back. */
  private async removeItem(it: Item): Promise<void> {
    const slug = this.slug;
    if (!slug) return;
    // Focus goes to the next item (else the one before, else the pills)
    // before the redraw, so a keyboard user keeps their place.
    const mine = this.main.querySelector<HTMLElement>(`[data-fk="rm:${it.id}"]`)?.closest(".vy-item");
    const near = (mine?.nextElementSibling ?? mine?.previousElementSibling)?.querySelector<HTMLElement>(".vy-open")
      ?? this.main.querySelector<HTMLElement>(".vy-pill.on");
    try {
      await invoke("voyage_remove", { slug, itemId: it.id });
      near?.focus();
      const name = it.title || it.locator;
      say(`Removed ${name}`, { label: "Undo", run: () => void invoke("voyage_restore", { slug, itemId: it.id }).then(() => void this.read(), (e) => say(`Couldn't undo: ${String(e)}`, undefined, true)) });
      await this.read();
    } catch (e) {
      say(`Not removed: ${String(e)}`, undefined, true);
    }
  }

  private drawEmpty(): void {
    const box = h("div", "vy-empty");
    box.append(
      icon("voyage"),
      h("h1", "", "No voyages yet"),
      h("p", "", "A voyage gathers what sessions made (charts, claude.ai pages, plans with their scenario verdicts, and reviews) across sessions and workspaces, on this machine."),
    );
    const nu = btn("vy-btn vy-pri", "New voyage", () => void this.newForm());
    nu.dataset.fk = "empty:new";
    const how = h("p", "vy-quiet");
    how.append(document.createTextNode("Or add from the Wake (Add to voyage in a row's menu, or ⇧V), or type "), h("code", "vy-code", "/voyage <name>"), document.createTextNode(" in a chat."));
    box.append(nu, how);
    this.main.replaceChildren(box);
    this.side.replaceChildren();
    this.root.classList.add("vy-none");
  }

  private drawMain(v: Shown): void {
    const now = Date.now();
    // A filter whose section is gone (its items removed since) shows everything.
    const ps = pills(v.items);
    if (!ps.some((p) => p.id === this.filter)) this.filter = "all";
    const top = h("header", "vy-head");
    top.append(h("h1", "vy-title", v.title));
    const desc = descLine(v);
    if (desc) top.append(h("p", "vy-desc", desc));
    const bar = h("div", "vy-pills");
    bar.setAttribute("role", "toolbar");
    bar.setAttribute("aria-label", "Show");
    for (const p of ps) {
      const b = btn(`vy-pill${this.filter === p.id ? " on" : ""}`, p.label, () => {
        this.filter = p.id;
        this.drawMain(v);
        this.refocus(`p:${p.id}`);
      });
      b.dataset.fk = `p:${p.id}`;
      b.setAttribute("aria-pressed", String(this.filter === p.id));
      bar.append(b);
    }
    if (v.items.length) top.append(bar);
    const body: HTMLElement[] = [top];
    const secs = sections(v.items).filter((s) => this.filter === "all" || s.id === this.filter);
    if (!v.items.length) {
      body.push(h("p", "vy-quiet", v.feeds.length
        ? "Nothing here yet. Its feeds bring charts, claude.ai pages, plans and reviews in as their sessions make them."
        : "Nothing here yet. Add from the Wake: Add to voyage in a row's menu, or ⇧V on the picked row."));
    }
    for (const s of secs) {
      const sec = h("section", `vy-sec vy-sec-${s.id}`);
      sec.setAttribute("aria-label", s.title);
      sec.append(h("h2", "vy-sh", s.title));
      if (s.id === "scenarios") {
        for (const p of s.items) sec.append(this.scenarioBlock(p));
      } else {
        const ul = h("ul", s.id === "made" ? "vy-grid" : "vy-rows");
        for (const it of s.items) ul.append(this.itemRow(it, now, s.id === "made"));
        sec.append(ul);
      }
      body.push(sec);
    }
    this.main.replaceChildren(...body);
  }

  /** One item: its kind, its title (which opens it), and its line. */
  private itemRow(it: Item, now: number, tile: boolean): HTMLLIElement {
    const li = h("li", `vy-item${tile ? " vy-tile" : ""}${it.gone ? " gone" : ""}`);
    li.dataset.kind = it.kind;
    const kind = h("span", "vy-kind");
    kind.append(icon(it.kind), document.createTextNode(KIND_WORD[it.kind]));
    const name = it.title || it.locator;
    const title = btn("vy-open", name, () => void this.openItem(it), it.gone ? `${name}: its row is gone; this opens what was kept` : name);
    title.dataset.fk = `i:${tile ? "t" : "r"}:${it.id}`;
    const meta = h("span", "vy-meta", itemMeta(it, now));
    meta.title = meta.textContent ?? "";
    const line = h("div", "vy-item-h");
    line.append(kind, title);
    if (it.gone) line.append(h("span", "vy-gone", "gone"));
    if (it.kind === "plan" && it.scenarios?.items.length) {
      const bad = it.scenarios.items.filter((s) => !s.pass).length;
      line.append(h("span", `vy-badge ${bad ? "bad" : "good"}`, bad ? `${bad} failing` : "scenarios pass"));
    }
    const rm = btn("vy-rm", "", () => void this.removeItem(it), `Remove from this voyage${it.source.startsWith("feed:") ? "; its feed won't bring it back" : ""}`);
    rm.setAttribute("aria-label", `Remove ${it.title || it.locator}`);
    rm.dataset.fk = `rm:${it.id}`;
    rm.append(icon("fail"));
    line.append(rm);
    li.append(line, meta);
    return li;
  }

  /** A plan's scenarios: one tile each, with its verdict, its failing
   *  checks and the media its run kept. */
  private scenarioBlock(p: Item): HTMLElement {
    const box = h("div", "vy-scen");
    const head = h("div", "vy-scen-h");
    const open = btn("vy-open", p.title || p.locator, () => void this.openItem(p));
    open.dataset.fk = `i:s:${p.id}`;
    head.append(icon("plan"), open);
    const all = btn("vy-btn", "Open the verdicts", () => void this.openItem(p, "scenarios"), "This plan's scenarios page, with each recording and shot");
    all.dataset.fk = `v:s:${p.id}`;
    head.append(all);
    box.append(head);
    const grid = h("ul", "vy-grid");
    // The failures first: they are what a reviewer needs to see.
    const scs = [...(p.scenarios?.items ?? [])].sort((a, b) => Number(a.pass) - Number(b.pass));
    for (const s of scs) {
      const li = h("li", `vy-tile vy-sc ${s.pass ? "pass" : "fail"}`);
      const t = h("div", "vy-item-h");
      const pill = h("span", `vy-verdict ${s.pass ? "good" : "bad"}`);
      pill.append(icon(s.pass ? "pass" : "fail"), document.createTextNode(verdictLine(s)));
      t.append(h("span", "vy-sc-t", s.title), pill);
      li.append(t);
      for (const f of s.failing) li.append(h("p", "vy-fail", failingLine(f)));
      // The judge's own words on a failure: what it saw.
      if (!s.pass && s.reason) li.append(h("p", "vy-why", s.reason));
      const m = mediaLine(s);
      if (m) li.append(h("span", "vy-meta", m));
      grid.append(li);
    }
    box.append(grid);
    return box;
  }

  private drawSide(v: Shown): void {
    // The New voyage form stands alone: closing it draws the column again.
    if (this.main.querySelector("form.vy-form")) return;
    const feeds = h("section", "vy-box");
    feeds.setAttribute("aria-label", "Feeds and adds");
    feeds.append(h("h3", "", "Feeds and adds"));
    const counts = fedCounts(v.feeds, v.items);
    if (!v.feeds.length) feeds.append(h("p", "vy-quiet", "No feeds: items join by hand."));
    for (const f of v.feeds) {
      const l = feedLabel(f);
      const row = h("div", `vy-feed${l.on ? "" : " off"}`);
      row.append(h("span", "vy-mono", `${l.kind} ${l.what}`), h("span", "vy-quiet", feedLine(l.on, counts.get(f.id) ?? 0)));
      row.title = f.value;
      feeds.append(row);
    }
    const adds = addsLine(v.items);
    if (adds) feeds.append(h("p", "vy-quiet", adds));
    // Focus in here stays on its control across the redraw: a comment read
    // that ends just after the card opens must not take Not now's focus.
    const had = this.side.contains(document.activeElement) ? this.focusKey() : undefined;
    this.side.replaceChildren(feeds, this.livingBox(v));
    if (v.hub_url) this.side.append(this.cameBack(v));
    this.refocus(had);
  }

  /** Came back: the page's comment threads, as text, with Pull, and a
   *  reply on a thread someone sent to Claude, posted only on Send. */
  private cameBack(v: Shown): HTMLElement {
    const box = h("section", "vy-box vy-back");
    box.setAttribute("aria-label", "Came back");
    box.append(h("h3", "", "Came back"), h("p", "vy-quiet", pullLine(v, Date.now())));
    // The last pull's failure stays until the next one.
    if (this.pullErr?.slug === v.slug) box.append(h("p", "vy-bad", `Comments not read: ${this.pullErr.text}`));
    const pulling = this.pulling === v.slug;
    const pb = btn("vy-btn", pulling ? "Reading comments…" : "Pull comments", () => void this.pull(v.slug, true), "read the page's comments now");
    pb.dataset.fk = "y:pull";
    pb.disabled = pulling;
    box.append(pb);
    if (!this.threads.length) {
      if (v.pulled_at) box.append(h("p", "vy-quiet", "No comments on the page yet."));
      return box;
    }
    const note = blockedNote(this.threads);
    if (note) {
      box.append(h("p", "vy-quiet", note));
      const o = btn("vy-btn", "Reply on claude.ai", () => void invoke("open_url", { url: v.hub_url }).catch((e) => say(String(e), undefined, true)), v.hub_url);
      o.dataset.fk = "y:open";
      box.append(o);
    }
    const now = Date.now();
    for (const t of this.threads.slice(0, 30)) {
      const th = h("article", `vy-thread${t.resolved ? " done" : ""}`);
      const head = h("div", "vy-thread-h");
      if (t.anchor) head.append(h("span", "vy-quiet", `on ${t.anchor}`));
      for (const tag of threadTags(t)) head.append(h("span", `vy-tag${tag.endsWith("new") ? " new" : ""}`, tag));
      th.append(head);
      for (const c of t.comments) {
        const row = h("div", "vy-comment");
        row.append(h("div", "vy-comment-by", `${c.author || "someone"}${c.at ? ` · ${ago(c.at, now) || c.at}` : ""}`), h("div", "vy-comment-body", c.body));
        th.append(row);
      }
      if (t.reply) {
        const row = h("div", "vy-comment vy-mine");
        row.append(h("div", "vy-comment-by", `You, as Claude${t.reply_sent_at ? ` · ${ago(t.reply_sent_at, now) || t.reply_sent_at}` : ""}`), h("div", "vy-comment-body", t.reply));
        th.append(row);
      }
      const r = this.replying?.slug === v.slug && this.replying.tid === t.id ? this.replying : null;
      // A thread Claude can't answer is said once, above the threads, and marked here.
      if (replyBlocked(t)) {
        if (!t.resolved) head.append(h("span", "vy-tag", "only you can answer"));
        box.append(th);
        continue;
      }
      if (!r) {
        const rb = btn("vy-btn", "Reply", () => {
          this.replying = { slug: v.slug, tid: t.id, text: "", sending: false };
          this.drawSide(v);
          this.refocus(`y:t:${t.id}`);
        }, "answer on the page, as Claude for you");
        rb.dataset.fk = `y:r:${t.id}`;
        th.append(rb);
      } else {
        const ta = h("textarea", "vy-input vy-reply") as HTMLTextAreaElement;
        ta.value = r.text;
        ta.rows = 3;
        ta.maxLength = 4000;
        ta.disabled = r.sending;
        ta.setAttribute("aria-label", "Your reply");
        ta.dataset.fk = `y:t:${t.id}`;
        ta.addEventListener("input", () => {
          r.text = ta.value;
          if (r.empty && ta.value.trim()) {
            r.empty = false;
            ta.removeAttribute("aria-invalid");
            hint.textContent = "It shows on the page as Claude, for you. ⌘Enter sends, Esc cancels.";
            hint.className = "vy-quiet";
            hint.removeAttribute("role");
          }
        });
        const hint = h("p", "vy-quiet", "It shows on the page as Claude, for you. ⌘Enter sends, Esc cancels.");
        hint.id = `vy-hint-${t.id}`;
        ta.setAttribute("aria-describedby", hint.id);
        if (r.empty) {
          ta.setAttribute("aria-invalid", "true");
          hint.textContent = "Type a reply first. ⌘Enter sends, Esc cancels.";
          hint.className = "vy-bad";
          hint.setAttribute("role", "alert");
        }
        const bar = h("div", "vy-form-bar");
        const send = btn("vy-btn vy-pri", r.sending ? "Sending…" : "Send", () => void this.sendReply(v.slug, t.id), "posts on the page as Claude for you; only this text, to this thread");
        send.dataset.fk = `y:s:${t.id}`;
        send.disabled = r.sending;
        const cancel = btn("vy-btn", "Cancel", () => {
          this.replying = null;
          this.drawSide(v);
          this.refocus(`y:r:${t.id}`);
        });
        cancel.dataset.fk = `y:c:${t.id}`;
        cancel.disabled = r.sending;
        bar.append(send, cancel);
        ta.addEventListener("keydown", (e) => {
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            cancel.click();
          } else if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
            e.preventDefault();
            send.click();
          }
        });
        th.append(ta, hint, bar);
        if (r.err) th.append(h("p", "vy-bad", `Not sent: ${r.err}`));
      }
      box.append(th);
    }
    if (this.threads.length > 30) box.append(h("p", "vy-quiet", `and ${this.threads.length - 30} more threads on the page`));
    return box;
  }

  /** Read the page's comments through the guarded run. `asked`: the person
   *  pressed Pull, so the answer is said either way. */
  private async pull(slug: string, asked: boolean): Promise<void> {
    if (this.pulling) return;
    this.pulling = slug;
    if (this.shownV) this.drawSide(this.shownV);
    try {
      const r = await invoke<{ new: number; threads: Thread[] }>("voyage_pull", { slug });
      this.pullErr = null;
      if (this.slug === slug) this.threads = r.threads;
      if (asked || r.new) say(pulledSaid(r.new));
    } catch (e) {
      this.pullErr = { slug, text: String(e) };
      say(`Comments not read: ${String(e)}`, undefined, true);
    } finally {
      this.pulling = null;
      await this.read(true);
    }
  }

  /** The person pressed Send on a reply: post it, as written, to that thread. */
  private async sendReply(slug: string, tid: string): Promise<void> {
    const r = this.replying;
    if (!r || r.slug !== slug || r.tid !== tid || r.sending) return;
    if (!r.text.trim()) {
      r.empty = true;
      if (this.shownV) this.drawSide(this.shownV);
      return this.refocus(`y:t:${tid}`);
    }
    r.sending = true;
    r.err = undefined;
    if (this.shownV) this.drawSide(this.shownV);
    try {
      await invoke("voyage_reply", { slug, thread: tid, text: r.text });
      this.replying = null;
      // Answered: what was new on it is read now.
      const t = this.threads.find((x) => x.id === tid);
      if (t) t.new = 0;
      say("Replied on the page");
    } catch (e) {
      r.sending = false;
      // The reason stays under the box until the next try.
      r.err = String(e);
      say(`Reply not sent: ${String(e)}`, undefined, true);
    } finally {
      await this.read();
      this.refocus(this.replying ? `y:t:${tid}` : `y:r:${tid}`);
    }
  }

  /** The Living page box: where the page stands, Keep in sync, Sync now,
   *  and the ask before a publish. Nothing leaves until the person presses
   *  Send in the ask, or turns Keep in sync on, or presses Sync now. */
  private livingBox(v: Shown): HTMLElement {
    const ex = h("section", "vy-box vy-export");
    ex.setAttribute("aria-label", "Living page");
    const card = this.approveBox(v.slug, "claude");
    const said = v.hub_url || this.session.state === "waiting" ? sessionLine(this.session, v.slug) : "";
    const busy = this.sending === v.slug ? "Publishing: Claude sends the page." : said || (this.syncing === v.slug ? "Syncing: Claude writes what changed." : "");
    ex.append(h("h3", "", "Living page"));
    // Two places share the box: each says which it is.
    if (this.notion?.set_up) ex.append(h("h4", "vy-place", "claude.ai"));
    if (card) ex.append(card);
    ex.append(h("p", "vy-quiet", card ? livingLine(v, Date.now()) : busy || livingLine(v, Date.now())));
    if (!card && this.session.state === "waiting") {
      const go = btn("vy-btn", `See ${this.session.title}`, () => this.openAsk(this.session.slug, "claude"), "open the voyage whose page waits for your OK");
      go.dataset.fk = "k:go";
      ex.append(go);
    }
    // A publish's failure stays until the next try; a sync's stays on the voyage until one lands.
    if (this.exportErr?.slug === v.slug) ex.append(h("p", "vy-bad", sentence(this.exportErr.text)));
    else if (v.hub_url && v.sync_error) ex.append(h("p", "vy-bad", `Last sync failed: ${sentence(v.sync_error)}`));
    if (v.hub_url) {
      const row = h("div", "vy-form-bar");
      const o = btn("vy-btn", "Open the page", () => void invoke("open_url", { url: v.hub_url }).catch((e) => say(String(e), undefined, true)), v.hub_url);
      o.dataset.fk = "x:open";
      const running = this.syncing === v.slug || (this.session.state === "running" && this.session.slug === v.slug);
      const sync = btn("vy-btn", running && !card ? "Syncing…" : "Sync now", () => void this.syncNow(v.slug), "write what changed to the page now");
      sync.dataset.fk = "x:sync";
      sync.disabled = !!this.syncing || !!this.sending || running || !!card;
      row.append(o, sync);
      ex.append(row);
      const keep = h("label", "vy-keep");
      const box = document.createElement("input");
      box.type = "checkbox";
      box.setAttribute("role", "switch");
      box.checked = !!v.keep_sync;
      box.dataset.fk = "x:keep";
      box.addEventListener("change", () => void this.keepSync(v.slug, box.checked));
      keep.append(box, h("span", "", "Keep in sync"));
      ex.append(keep);
      if (!card) ex.append(h("p", "vy-quiet vy-keep-note", keepLine(!!v.keep_sync)));
    }
    // A publish waits for the sync's answer: its ask gives way to the card.
    const asking = this.session.state === "waiting";
    const ask = this.ask?.slug === v.slug && !asking ? this.ask.p : null;
    if (!ask) {
      const b = btn("vy-btn", this.sending === v.slug ? "Publishing…" : this.previewing ? "Reading what goes…" : v.hub_url ? "Publish again…" : "Publish to claude.ai…", () => void this.askPublish(v.slug), "see what would be sent before anything leaves");
      b.dataset.fk = "x:ask";
      b.disabled = !!this.sending || this.previewing || !!this.syncing || asking;
      ex.append(b);
      this.addNotion(ex, v);
      return ex;
    }
    const a = publishAsk(ask);
    const box = h("div", "vy-ask");
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", "Publish this voyage to claude.ai?");
    box.append(h("h4", "", "Publish to claude.ai?"), h("p", "", a.lead), h("p", "", a.going), h("p", "", a.stays), h("p", "vy-quiet", a.after));
    const bar = h("div", "vy-form-bar");
    const send = btn("vy-btn vy-pri", "Send to claude.ai", () => void this.sendPublish(v.slug, ask.key));
    send.dataset.fk = "x:send";
    const cancel = btn("vy-btn", "Cancel", () => this.cancelPublish());
    cancel.dataset.fk = "x:cancel";
    bar.append(send, cancel);
    box.append(bar);
    box.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      this.cancelPublish();
    });
    ex.append(box);
    this.addNotion(ex, v);
    return ex;
  }

  /** The box's second part, once Notion is set up: where the voyage stands
   *  there and what the person can do. Before a first send it says where the
   *  page would go. Only a send, a sync or Keep in sync writes anything. */
  private addNotion(ex: HTMLElement, v: Shown): void {
    const n = this.notion;
    if (!n?.set_up) return;
    const s = this.sessions.notion;
    const at = notionAt(n);
    const box = h("div", "vy-notion");
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", "Notion");
    box.tabIndex = -1;
    box.dataset.fk = "n:box";
    box.append(h("h4", "vy-place", "Notion"));
    ex.append(box);
    const card = this.approveBox(v.slug, "notion");
    if (card) box.append(card);
    const busy = this.toNotion === v.slug || (s.state === "running" && s.slug === v.slug);
    const said = card ? "" : notionSession(s, v.slug, at) || (busy ? (at === "there" ? "Syncing: Claude writes what changed." : "Sending: Claude makes the page.") : "");
    const held = busy || !!card || !!this.toNotion;
    const ask = this.notionAsked?.slug === v.slug && at === "new" && !held ? this.notionAsked.p : null;
    // A card or a preview already says where a first page would go.
    if (at === "there" || !(card || ask)) box.append(h("p", "vy-quiet", said || notionLine(n, Date.now())));
    if (!card && s.state === "waiting") {
      const go = btn("vy-btn", `See ${s.title}`, () => this.openAsk(s.slug, "notion"), "open the voyage whose page waits for your OK");
      go.dataset.fk = "nk:go";
      box.append(go);
    }
    const bad = busy || card ? "" : notionTrouble(n);
    if (bad) box.append(h("p", "vy-bad", sentence(bad)));
    const act = (key: string, text: string, fn: () => void, title: string, cls = "") => {
      const b = btn(`vy-btn${cls}`, text, fn, title);
      b.dataset.fk = `n:${key}`;
      return b;
    };
    const row = h("div", "vy-form-bar");
    if (at === "there") {
      const sync = act("sync", busy ? "Syncing…" : "Sync now", () => void this.sendNotion(v.slug), "write what changed to the page in Notion now");
      sync.disabled = held;
      row.append(act("open", "Open in Notion", () => this.openUrl(n.page.url), n.page.url), sync);
    } else if (at === "new" && !ask) {
      const look = act("look", "Preview", () => void this.previewNotion(v.slug), "see what would be sent, sending nothing");
      const send = act("send", busy ? "Sending…" : "Send to Notion", () => void this.sendNotion(v.slug), `make its page under ${n.parent}`, " vy-pri");
      look.disabled = send.disabled = held;
      row.append(look, send);
    } else if (at !== "new") {
      const again = act("again", busy ? "Sending…" : "Make a new page", () => void this.sendNotion(v.slug, true), `make another page under ${n.parent}; the old one is left alone`);
      again.disabled = held;
      row.append(again);
    }
    if (ask) box.append(this.notionPreview(v.slug, ask));
    else if (at === "there" || !card) box.append(row);
    if (at === "there") {
      const keep = h("label", "vy-keep");
      const sw = document.createElement("input");
      sw.type = "checkbox";
      sw.setAttribute("role", "switch");
      sw.setAttribute("aria-label", "Keep the Notion page in sync");
      sw.checked = n.page.keep_sync;
      sw.dataset.fk = "n:keep";
      sw.addEventListener("change", () => void this.keepNotion(v.slug, sw.checked));
      keep.append(sw, h("span", "", "Keep in sync"));
      box.append(keep);
      // Said once in the box: claude.ai's switch says it when it has one.
      if (!v.hub_url && !card) box.append(h("p", "vy-quiet vy-keep-note", keepLine(n.page.keep_sync)));
    }
    const setup = btn("vy-more", "Notion setup", () => this.onNotionSetup(), "open Connections at Notion");
    setup.dataset.fk = "n:setup";
    box.append(setup);
  }

  /** What a first send would make. */
  private notionPreview(slug: string, p: NotionPreview): HTMLElement {
    const a = notionAsk(p);
    const box = h("div", "vy-ask vy-look");
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", "What would go to Notion");
    box.append(h("p", "", a.lead));
    if (p.line) box.append(h("blockquote", "vy-look-line", p.line));
    box.append(h("p", "", a.going), h("p", "vy-quiet", a.stays));
    const close = () => {
      this.notionAsked = null;
      if (this.shownV) this.drawSide(this.shownV);
      this.refocusNotion("n:look");
    };
    const send = btn("vy-btn vy-pri", "Send to Notion", () => void this.sendNotion(slug));
    send.dataset.fk = "n:send";
    const cancel = btn("vy-btn", "Cancel", close);
    cancel.dataset.fk = "n:cancel";
    const bar = h("div", "vy-form-bar");
    bar.append(send, cancel);
    box.append(bar);
    box.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      close();
    });
    return box;
  }

  /** Focus the first of these that is there and on, else Notion's part of the
   *  box: a button that went leaves the keys where Tab goes on from. */
  private refocusNotion(...keys: string[]): void {
    for (const k of [...keys, "n:box"]) {
      const b = this.side.querySelector<HTMLElement>(`[data-fk="${k}"]:not(:disabled)`);
      if (b) return b.focus({ preventScroll: true });
    }
  }

  private openUrl(url: string): void {
    void invoke("open_url", { url }).catch((e) => say(String(e), undefined, true));
  }

  private async previewNotion(slug: string): Promise<void> {
    try {
      const p = await invoke<NotionPreview>("notion_preview", { slug });
      if (this.slug !== slug || !this.shownV) return;
      this.notionAsked = { slug, p };
      this.drawSide(this.shownV);
      this.refocusNotion("n:cancel");
      this.side.querySelector(".vy-notion")?.scrollIntoView({ block: "nearest" });
    } catch (e) {
      say(`Can't build the page: ${sentence(String(e))}`, undefined, true);
    }
  }

  /** Send to Notion, Sync now and, with `anew`, Make a new page. */
  private async sendNotion(slug: string, anew = false): Promise<void> {
    if (this.toNotion) return;
    const first = anew || !this.notion || notionAt(this.notion) !== "there";
    this.toNotion = slug;
    this.notionAsked = null;
    if (this.shownV) this.drawSide(this.shownV);
    this.refocusNotion();
    try {
      const r = await invoke<Parameters<typeof syncedSaid>[0]>(anew ? "notion_new_page" : "notion_sync", { slug });
      say(first && r.written !== undefined ? "Sent to Notion" : syncedSaid(r), undefined, !!r.error);
    } catch (e) {
      say(`${first ? "Not sent" : "Not synced"}: ${sentence(String(e))}`, undefined, true);
    } finally {
      this.toNotion = "";
      // Only someone still where the press left them is moved on.
      const here = this.slug === slug && this.focusKey() === "n:box";
      await this.read(true);
      if (here && !this.asks(slug)) this.refocusNotion(...(first ? ["n:open", "n:send", "n:again"] : ["n:sync", "n:again"]));
    }
  }

  private async keepNotion(slug: string, on: boolean): Promise<void> {
    try {
      await invoke("notion_keep", { slug, on });
      say(on ? "Keeping the Notion page in sync" : "Keep in sync is off for Notion");
    } catch (e) {
      say(sentence(String(e)), undefined, true);
    } finally {
      await this.read();
      if (this.slug === slug) this.refocusNotion("n:keep");
    }
  }

  /** The card a sync's ask opens at the top of the box, null when this
   *  voyage has none. Only its Approve lets the write go: Not now has the
   *  focus, and Escape is Not now. */
  private approveBox(slug: string, place: Place): HTMLElement | null {
    const s = this.sessions[place];
    const k = CARD[place];
    const c = approveCard(s, slug, place);
    if (!c) return null;
    const box = h("div", "vy-ask vy-ok");
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", c.head);
    // A click on the card's words keeps Escape working.
    box.tabIndex = -1;
    box.dataset.fk = `${k}:card`;
    const { id } = s;
    const words = h("figure", "vy-words");
    const quote = h("blockquote", "", c.quote);
    quote.id = "vy-ok-words";
    words.append(h("figcaption", "", "Claude Code says"), quote);
    // Two lines of the quote show until asked for the rest; a redraw keeps the choice.
    if (c.quote.length > 60) {
      const more = btn("vy-more", "", () => {
        this.wordsAll = this.wordsAll === id ? "" : id;
        fold();
      });
      more.dataset.fk = "k:more";
      more.setAttribute("aria-controls", quote.id);
      const fold = () => {
        const all = this.wordsAll === id;
        words.classList.toggle("cut", !all);
        more.textContent = all ? "Show less" : "Show all";
        more.setAttribute("aria-expanded", String(all));
      };
      fold();
      words.append(more);
    }
    const lead = h("p", "", c.lead);
    lead.id = `vy-ok-lead-${place}`;
    const page = h("p", "vy-quiet vy-ok-page", c.page);
    page.title = s.url;
    box.append(h("h4", "", c.head), lead);
    if (c.page) box.append(page);
    if (c.quote) box.append(words);
    box.append(h("p", "vy-quiet", c.after));
    const bar = h("div", "vy-form-bar");
    const yes = btn("vy-btn vy-pri", "Approve", () => void this.answer(id, true, place));
    yes.dataset.fk = `${k}:yes`;
    box.dataset.ask = id;
    // A redraw of a card already up keeps its time; one that comes back into
    // view (another voyage, the form, another tab) starts again.
    const up = [...this.side.querySelectorAll<HTMLElement>(".vy-ok")].some((x) => x.dataset.ask === id && x.dataset.fk === `${k}:card`);
    if (!up || this.drawn[place].id !== id) this.drawn[place] = { id, at: performance.now() };
    const wait = this.drawn[place].at + SETTLE - performance.now();
    yes.disabled = wait > 0;
    if (wait > 0) window.setTimeout(() => (yes.disabled = false), wait);
    const no = btn("vy-btn", "Not now", () => void this.answer(id, false, place), place === "claude" ? "hold syncs until you press Sync now" : "send nothing to Notion until you ask again");
    no.dataset.fk = `${k}:no`;
    no.setAttribute("aria-describedby", lead.id);
    bar.append(yes, no);
    box.append(bar);
    box.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      void this.answer(id, false, place);
    });
    return box;
  }

  /** Read what a publish would send and ask about it; Cancel takes focus. */
  private async askPublish(slug: string): Promise<void> {
    if (this.previewing) return;
    this.previewing = true;
    if (this.shownV) this.drawSide(this.shownV);
    try {
      const p = await invoke<PublishPreview>("voyage_publish_preview", { slug });
      if (this.slug !== slug || !this.shownV) return;
      this.ask = { slug, p };
      this.exportErr = null;
      this.drawSide(this.shownV);
      // Focus Cancel without scrolling to it, and show the ask from its top:
      // what goes and where, before the buttons.
      this.side.querySelector<HTMLElement>('[data-fk="x:cancel"]')?.focus({ preventScroll: true });
      this.side.querySelector(".vy-export")?.scrollIntoView({ block: "start" });
    } catch (e) {
      this.exportErr = { slug, text: `can't build the page: ${String(e)}` };
      say(`Can't build the page: ${String(e)}`, undefined, true);
    } finally {
      this.previewing = false;
      if (!this.ask && this.shownV) {
        this.drawSide(this.shownV);
        // Focus goes back only on the voyage that asked: one opened meanwhile keeps its own.
        if (this.slug === slug) this.refocus("x:ask");
      }
    }
  }

  private cancelPublish(): void {
    this.ask = null;
    if (this.shownV) this.drawSide(this.shownV);
    this.refocus("x:ask");
  }

  /** The person said Send: the page is published, then its rows written. */
  private async sendPublish(slug: string, key: string): Promise<void> {
    this.ask = null;
    this.sending = slug;
    if (this.shownV) this.drawSide(this.shownV);
    this.refocus("x:ask");
    try {
      // This answers once the page lands; its rows follow in a sync (setSession).
      const r = await invoke<{ url: string }>("voyage_publish", { slug, key });
      const open = { label: "Open", run: () => void invoke("open_url", { url: r.url }).catch((e) => say(String(e), undefined, true)) };
      say(this.session.state === "resting" ? "Published to claude.ai; its rows wait for Sync now" : "Published to claude.ai; its rows follow", open);
    } catch (e) {
      this.exportErr = { slug, text: String(e) };
      say(sentence(String(e)), undefined, true);
    } finally {
      this.sending = "";
      // A finished publish never redraws under someone typing.
      await this.read(true);
    }
  }

  /** Sync now: what changed goes to the page in one guarded run. */
  private async syncNow(slug: string): Promise<void> {
    if (this.syncing) return;
    this.syncing = slug;
    this.exportErr = null;
    if (this.shownV) this.drawSide(this.shownV);
    try {
      const r = await invoke<Parameters<typeof syncedSaid>[0]>("voyage_sync_now", { slug });
      say(syncedSaid(r), undefined, !!r.error);
    } catch (e) {
      say(`Not synced: ${sentence(String(e))}`, undefined, true);
    } finally {
      this.syncing = "";
      await this.read(true);
      // The card keeps the focus it took.
      if (this.slug === slug && !approveCard(this.session, slug)) this.refocus("x:sync");
    }
  }

  /** Keep in sync on or off; on syncs what changed soon after. */
  private async keepSync(slug: string, on: boolean): Promise<void> {
    try {
      await invoke("voyage_keep_sync", { slug, on });
      say(on ? "Keeping the page in sync" : "Keep in sync is off");
    } catch (e) {
      say(String(e), undefined, true);
    } finally {
      await this.read();
      if (this.slug === slug) this.refocus("x:keep");
    }
  }

  /** Open an item the way its Wake row opens: a page in the Dock, a chart's
   *  studio, or the browser. A gone row opens its link if it had one. */
  private async openItem(it: Item, sub = ""): Promise<void> {
    if (it.row_id != null && this.onOpenItem?.(it, sub)) return;
    try {
      if (it.row_id == null) {
        if (it.url) return void (await invoke("open_url", { url: it.url }));
        return say(`${it.title || it.locator}: its row is gone, and it had no link`);
      }
      const o = await invoke<{ sheet: string | null; web?: string | null; detail: string }>("wake_open", { id: it.row_id, sub, here: true });
      if (o.sheet) this.onOpenPage({ path: o.sheet, title: it.title || it.locator, dir: it.ws });
      else if (o.web) this.onOpenWeb(o.web, it.ws);
      else if (o.detail) say(o.detail);
    } catch (e) {
      say(String(e), undefined, true);
    }
  }
}
