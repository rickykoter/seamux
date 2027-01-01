import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Decision } from "./decisions";
import { catSvg } from "./panecat";
import { PalettePlaces } from "./palette_online";
import { asideOf, noteHits, rowsOf, search, tailOf, type FamilyIn, type Field, type Hit, type Inputs, type NoteHit, type NoteIn, type PlanIn, type Pr, type Row, type TileIn } from "./search";
import { ago } from "./tiles";
import { say, UNTIL_SHORT, untilSaid, wakesAt, type Level, type TuckRow } from "./tuck";

/** A hidden row's until: "until it needs you", "until 3:00 PM", "until you
 *  bring it back". Every level reads as hidden; only the until differs. */
const untilOf = (r: Row): string =>
  r.park ? PARKED[r.park] :
  r.level === "mute" || r.level === "snooze" || r.level === "tuck" ? untilSaid(r.level as Level, r.until || undefined) : "";

/** A parked row's words, full and cut to the narrow column. */
const PARKED = { closed: "parked, resumes when you bring it back", pending: "parking when the turn ends" } as const;
const PARKED_SHORT = { closed: "parked", pending: "parking" } as const;

/** A hidden row's until, for the row's narrow right column: "until needed",
 *  a snooze's "until 3 PM" (its :00 dropped), or "until you ask" for a plain
 *  hide. The full words (untilOf) are in the row's tooltip. */
const untilShort = (r: Row): string =>
  r.park ? PARKED_SHORT[r.park] :
  r.level === "snooze" ? (r.until ? `until ${wakesAt(r.until).replace(/:00(?=\s)/, "")}` : "for now") : r.level === "mute" || r.level === "tuck" ? UNTIL_SHORT[r.level] : "";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** `text` with the letters at `at` underlined, as nodes. */
function marked(text: string, at: number[] | undefined): Node[] {
  if (!at?.length) return [document.createTextNode(text)];
  const set = new Set(at);
  const out: Node[] = [];
  let run = "", on = false;
  const flush = () => {
    if (!run) return;
    out.push(on ? el("mark", "", run) : document.createTextNode(run));
    run = "";
  };
  // One UTF-16 unit at a time: fuzzy()'s indices count the same units.
  text.split("").forEach((c, i) => {
    if (set.has(i) !== on) { flush(); on = set.has(i); }
    run += c;
  });
  flush();
  return out;
}

/** A session's state as a small dot in the tier colours (no emoji). */
function dot(r: Row): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const s = document.createElementNS(ns, "svg");
  s.setAttribute("viewBox", "0 0 10 10");
  s.setAttribute("class", `search-dot ${r.level ? "away" : r.state}`);
  s.setAttribute("aria-hidden", "true");
  const c = document.createElementNS(ns, "circle");
  c.setAttribute("cx", "5"); c.setAttribute("cy", "5"); c.setAttribute("r", r.level ? "3.4" : "4");
  s.append(c);
  return s;
}

const STATE_SAID: Record<string, string> = { needs_input: "needs you", working: "working", idle: "idle", ended: "ended", shell: "terminal" };

/** sessions.rs LastExchange. */
type LastExchange = { prompt: string; reply: string; session: string; at: number };

const CI_SAID: Record<string, string> = { pass: "passing", fail: "failing", run: "running" };
const REVIEW_SAID: Record<string, string> = { approved: "approved", changes: "changes requested" };

type ViewsIn = { plans?: PlanIn[]; families?: FamilyIn[]; decisions?: Decision[]; tucked?: TuckRow[]; priority?: Record<string, number>; branches?: Record<string, string>; pr?: Record<string, Pr>; notes?: NoteIn[] };

/** How many of the newest notifications the strip shows, each on ⌥1 to ⌥N. */
const STRIP = 3;

/** A notification's dot in the session dot's colours: amber when it asked
 *  for you, grey otherwise, a hollow ring when its banner was not shown. */
const NOTE_STATE: Record<string, string> = { waiting: "needs_input", reminder: "needs_input", blocked: "needs_input" };
function noteDot(n: NoteIn): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const s = document.createElementNS(ns, "svg");
  s.setAttribute("viewBox", "0 0 10 10");
  s.setAttribute("class", `search-dot ${n.shown ? NOTE_STATE[n.kind] ?? "idle" : "away"}`);
  s.setAttribute("aria-hidden", "true");
  const c = document.createElementNS(ns, "circle");
  c.setAttribute("cx", "5"); c.setAttribute("cy", "5"); c.setAttribute("r", n.shown ? "4" : "3.4");
  s.append(c);
  return s;
}

/** Session search: every open session, tucked and muted ones below, ranked by
 *  match then priority (search.ts); a preview of the one selected beside the
 *  list, and the places off this Mac down its side (palette_online.ts). ⌘K (a shell.rs sheet key, so it works in a framed page too) or
 *  ⌥⇧Space from any app opens it; the Search chip in the strip does too. */
export class Palette {
  chip = el("button", "tuck-chip");
  private el = el("div", "palette");
  private card = el("div", "palette-card search");
  private input = el("input", "palette-q");
  private list = el("div", "palette-list");
  private preview = el("div", "search-preview");
  /** The newest notifications, under the input: ⌥1 to ⌥3 jump to them. */
  private strip = el("div", "search-strip");
  /** Notifications matching the query, listed after the sessions. */
  private notes: NoteHit[] = [];
  private foot = el("div", "palette-foot");
  /** The places down the side, and what one off this Mac has. */
  private places: PalettePlaces;
  private tiles: TileIn[] = [];
  private views: ViewsIn = {};
  private rows: Row[] = [];
  private shown: Hit[] = [];
  private sel = 0;
  /** The selected row's key: a frame that re-ranks the list keeps it selected. */
  private selKey = "";
  /** The selection the list was last scrolled to. */
  private scrolledTo = "";
  private home = "";
  /** The selected row's last exchange, by workspace, and the row's `since`
   *  when it was read: the next draw asks again only once the row's state
   *  has changed since (a turn ended or began), and shows this one meanwhile. */
  private ex: { ws: string; since: number; data: LastExchange | null } | null = null;
  /** The workspace whose last exchange is being asked for, "" when none. */
  private asking = "";
  /** Show a workspace's pane in the Dock (main.ts: tabs, then DockView.jump). */
  onJump: (ws: string, pane: string) => void = () => {};

  constructor() {
    this.chip.type = "button";
    this.chip.hidden = true;
    this.chip.title = "Search sessions, GitHub and your connected services (⌘K)";
    this.chip.addEventListener("click", () => this.open());
    this.el.hidden = true;
    this.card.setAttribute("role", "dialog");
    this.card.setAttribute("aria-label", "Search");
    this.input.type = "search";
    this.input.spellcheck = false;
    this.input.addEventListener("input", () => { this.sel = 0; this.selKey = ""; this.places.typed(); this.draw(); });
    this.input.addEventListener("keydown", (e) => this.key(e));
    this.list.id = "search-list";
    this.list.setAttribute("role", "listbox");
    this.preview.setAttribute("aria-live", "polite");
    const body = el("div", "search-body");
    body.append(this.list, this.preview);
    this.places = new PalettePlaces(this.input, body, { close: () => this.close(), redraw: () => this.draw(), keys: () => this.keycaps(this.places.keys()), say: (m) => say(m, undefined, true) });
    this.places.start();
    this.card.append(this.input, this.strip, this.places.el, this.foot);
    // → put the focus on the preview's links and panes: Escape brings it back.
    this.preview.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      this.input.focus();
    });
    this.el.append(this.card);
    this.el.addEventListener("click", (e) => e.target === this.el && this.close());
    document.body.append(this.el);
    // ⌘K from the app's own views; shell.rs's sheet key covers a framed page.
    document.addEventListener(
      "keydown",
      (e) => {
        // While open, the palette has every key: none reaches the view behind.
        if (!this.el.hidden && !this.card.contains(e.target as Node) && !(e.metaKey && e.key.toLowerCase() === "k")) {
          e.stopImmediatePropagation();
          e.preventDefault();
          if (e.key === "Escape") this.close();
          else this.input.focus();
          return;
        }
        if (e.metaKey && !e.shiftKey && !e.altKey && e.key.toLowerCase() === "k") {
          e.preventDefault();
          e.stopImmediatePropagation();
          this.toggle();
        }
      },
      true,
    );
  }

  async start(): Promise<void> {
    try {
      this.home = await invoke<string>("home_dir");
    } catch {
      this.home = "";
    }
    await listen<{ tiles?: TileIn[] }>("wall:frame", (e) => { this.tiles = e.payload.tiles ?? []; this.refresh(); });
    await listen<ViewsIn>("views:frame", (e) => { this.views = e.payload; this.refresh(); });
    // ⌘K while focus is in a framed page or a terminal (a shell.rs sheet key).
    await listen<string>("sheet:key", (e) => { if (e.payload === "search") this.toggle(); });
    // ⌥⇧Space from anywhere: shell.rs has already brought the window up.
    await listen("search:open", () => this.open());
    const [w, v] = await Promise.all([invoke<{ tiles?: TileIn[] } | null>("wall_frame"), invoke<ViewsIn | null>("views_frame")]);
    if (w) this.tiles = w.tiles ?? [];
    if (v) this.views = v;
    this.refresh();
  }

  private inputs(): Inputs {
    const asks = (this.views.decisions ?? []).flatMap((d) =>
      d.kind === "question" ? [{ ws: d.ws, text: d.questions.map((q) => q.question).join(" ") }]
      : d.kind === "asked" ? [{ ws: d.ws, text: d.question }] : []);
    const gates = (this.views.decisions ?? []).flatMap((d) => d.kind === "gate" ? [{ ws: d.ws, slug: d.slug, n: d.n, checks: d.checks }] : []);
    return {
      tiles: this.tiles, plans: this.views.plans ?? [], families: this.views.families ?? [], gates, asks, tucked: this.views.tucked ?? [],
      priority: this.views.priority ?? {}, branches: this.views.branches ?? {}, pr: this.views.pr ?? {},
    };
  }

  /** A frame came in: the chip always follows; the rows are rebuilt only
   *  while the search is open (open() builds them afresh). */
  private refresh(): void {
    const tucked = this.views.tucked ?? [];
    const waiting = tucked.some((r) => r.level === "tuck" && r.waiting);
    // Always there, so search has a way in without knowing ⌘K. The count of
    // hidden rows is in its tooltip, not on it: these are the app's muted,
    // snoozed and tucked worktrees, while the Dock rail's "Hidden" shelf
    // counts snoozed, tucked and merged-and-idle rows (muted ones stay in the
    // list, dimmed), so two "N hidden" side by side would disagree.
    this.chip.hidden = false;
    this.chip.replaceChildren(document.createTextNode("Search ⌘K"));
    const n = tucked.length;
    this.chip.title = n ? `Search sessions, ${n} hidden ${n === 1 ? "one" : "ones"} too, GitHub and your connected services (⌘K)` : "Search sessions, GitHub and your connected services (⌘K)";
    if (waiting) {
      const d = el("i", "tuck-dot");
      d.setAttribute("aria-label", "a hidden workspace needs you");
      this.chip.append(d);
    }
    this.chip.classList.toggle("waiting", waiting);
    if (!this.el.hidden) {
      this.rows = rowsOf(this.inputs());
      // A place off this Mac shows nothing a frame changes, but the count.
      if (this.places.online) this.places.count(search(this.rows, this.input.value).length);
      else this.draw();
    }
  }

  toggle(): void {
    if (this.el.hidden) this.open();
    else this.close();
  }

  /** Open it afresh; already open (⌥⇧Space again), keep what is typed. */
  open(): void {
    if (!this.el.hidden) {
      this.input.focus();
      return;
    }
    this.el.hidden = false;
    this.input.value = "";
    this.sel = 0;
    this.selKey = "";
    this.scrolledTo = "";
    this.rows = rowsOf(this.inputs());
    this.places.start();
    this.draw();
    this.input.focus();
  }

  close(): void {
    this.places.stop();
    this.el.hidden = true;
    this.input.blur();
  }

  private tilde(p: string): string {
    return this.home && p.startsWith(this.home + "/") ? "~" + p.slice(this.home.length) : p;
  }

  private draw(): void {
    this.shown = search(this.rows, this.input.value);
    this.notes = noteHits(this.views.notes ?? [], this.input.value);
    this.places.count(this.shown.length);
    if (this.places.online) {
      this.strip.hidden = true;
      this.places.draw();
      this.keycaps(this.places.keys());
      return;
    }
    this.drawStrip();
    // The selection follows its row through a re-rank; a row that left the
    // list leaves the selection where it was, kept in range. Sessions come
    // first, then the notifications that match.
    const total = this.shown.length + this.notes.length;
    const kept = this.selKey ? this.keys().indexOf(this.selKey) : -1;
    this.sel = kept >= 0 ? kept : Math.min(this.sel, Math.max(0, total - 1));
    this.selKey = this.keys()[this.sel] ?? "";
    if (!total) {
      const empty = el("div", "search-empty");
      const cat = el("div", "search-cat");
      cat.innerHTML = catSvg("perk");
      empty.append(cat, el("p", "", this.rows.length ? "nobody by that name" : "no sessions open yet"));
      this.list.replaceChildren(empty);
      this.preview.replaceChildren();
      this.drawFoot(undefined, true);
      return;
    }
    const kids: Node[] = [];
    let tuckedYet = false;
    this.shown.forEach((h, i) => {
      if (h.row.level && !tuckedYet) {
        tuckedYet = true;
        kids.push(el("div", "search-sect", "hidden"));
      }
      kids.push(this.rowEl(h, i));
    });
    if (this.notes.length) {
      kids.push(el("div", "search-sect", "notifications"));
      this.notes.forEach((h, k) => kids.push(this.noteEl(h, this.shown.length + k)));
    }
    this.list.replaceChildren(...kids);
    // Brought into view only when the selection moves: a frame that redraws
    // the same selection leaves the list where the person scrolled it.
    if (this.selKey !== this.scrolledTo) {
      this.scrolledTo = this.selKey;
      this.list.querySelector(".palette-row.sel")?.scrollIntoView({ block: "nearest" });
    }
    const note = this.selNote();
    if (note) {
      this.drawNotePreview(note);
      this.drawFoot(undefined);
    } else {
      this.drawPreview(this.shown[this.sel]);
      this.drawFoot(this.shown[this.sel]?.row);
    }
  }

  /** Every listed row's key, sessions then notifications. */
  private keys(): string[] {
    return [...this.shown.map((h) => h.row.key), ...this.notes.map((h) => h.key)];
  }

  /** The selected notification, when the selection is past the sessions. */
  private selNote(): NoteHit | undefined {
    return this.sel >= this.shown.length ? this.notes[this.sel - this.shown.length] : undefined;
  }

  /** The newest few notifications, each a button with its ⌥ key. Hidden
   *  while the log has none. */
  private drawStrip(): void {
    const newest = (this.views.notes ?? []).slice(0, STRIP);
    this.strip.hidden = !newest.length;
    this.strip.replaceChildren(...newest.map((n, i) => {
      const b = el("button", `search-strip-item${n.shown ? "" : " skip"}`);
      b.type = "button";
      b.title = `${n.title}${n.body ? " · " + n.body : ""}${n.shown ? "" : " (not shown)"}`;
      b.append(el("kbd", "", `⌥${i + 1}`), noteDot(n), el("span", "search-strip-title", n.title),
        el("span", "palette-when", ago(Date.now() - n.at)));
      b.addEventListener("click", () => this.jumpNote(n));
      return b;
    }));
  }

  /** ⌥1 to ⌥3: the strip's entry, if there is one. */
  private jumpStrip(k: number): void {
    const n = (this.views.notes ?? []).slice(0, STRIP)[k - 1];
    if (n) this.jumpNote(n);
  }

  /** Show a notification's workspace with its pane. */
  private jumpNote(n: NoteIn): void {
    this.close();
    if (n.ws) this.onJump(n.ws, n.pane);
  }

  /** A notification in the list: its dot, its title (marked), what matched
   *  in its body, and when (or that it was not shown). */
  private noteEl(h: NoteHit, i: number): HTMLElement {
    const n = h.note;
    const row = el("div", `palette-row search-row search-note${i === this.sel ? " sel" : ""}${n.shown ? "" : " away"}`);
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(i === this.sel));
    const name = el("span", "palette-name");
    const b = el("b");
    b.append(...marked(n.title, h.marks.title));
    name.append(noteDot(n), b);
    row.append(name);
    if (h.marks.body?.length) {
      const meta = el("span", "palette-meta ask");
      meta.append(...marked(n.body, h.marks.body));
      row.append(meta);
    }
    row.append(el("span", "palette-when", n.shown ? ago(Date.now() - n.at) : "not shown"));
    row.addEventListener("click", () => this.jumpNote(n));
    return row;
  }

  /** The selected notification in full: its title, body, and when. */
  private drawNotePreview(h: NoteHit): void {
    const n = h.note;
    const head = el("div", "search-p-head");
    const t = el("b");
    t.append(...marked(n.title, h.marks.title));
    head.append(noteDot(n), t);
    const bits: Node[] = [head];
    const line = (label: string, text: string, at?: number[]) => {
      if (!text) return;
      const p = el("p", "search-p-line");
      const v = el("span", "search-p-v");
      v.append(...marked(text, at));
      p.append(el("span", "search-p-k", label), v);
      bits.push(p);
    };
    line("said", n.body, h.marks.body);
    line("when", `${ago(Date.now() - n.at)} ago`);
    if (!n.shown) line("banner", n.why === "on screen" ? "not shown: you were looking at it" : "not shown");
    this.preview.replaceChildren(...bits);
  }

  /** The keys that do something now: ⌘↵ only on a hidden row, ⇧⌘↵ only
   *  while some row is hidden until needed. ⇧⌘↵ (tuck_unmute_all) brings
   *  back those alone, never a snoozed or tucked one, and its hint says just
   *  that, in the words the rows use (never "muted"). */
  private drawFoot(sel: Row | undefined, none = false): void {
    // [key, what it does]: the key set as a keycap, so the line scans as a list.
    const keys: [string, string][] = none ? [] : [["↵", "jump"]];
    if (sel?.level) keys.push(["⌘↵", "show again"]);
    const muted = this.rows.filter((r) => r.level === "mute").length;
    if (muted) keys.push(["⇧⌘↵", "show the ones hidden until needed"]);
    const recent = Math.min(STRIP, (this.views.notes ?? []).length);
    if (recent) keys.push([recent === 1 ? "⌥1" : `⌥1-${recent}`, recent === 1 ? "newest notification" : "recent notifications"]);
    if (this.preview.querySelector("a, button")) keys.push(["→", "its links"]);
    keys.push(["⇥", "next place"], ["esc", "close"]);
    this.keycaps(keys);
  }

  private keycaps(keys: [string, string][]): void {
    this.foot.replaceChildren(...keys.map(([k, what]) => {
      const item = el("span", "palette-key");
      item.append(el("kbd", "", k), ` ${what}`);
      return item;
    }));
  }

  /** One line: the name, then (muted) what else is worth seeing (asideOf),
   *  then the time, or for a hidden row when it comes back. */
  private rowEl(h: Hit, i: number): HTMLElement {
    const r = h.row;
    const row = el("div", `palette-row search-row${i === this.sel ? " sel" : ""}${r.level ? " away" : ""}`);
    row.setAttribute("role", "option");
    row.setAttribute("aria-selected", String(i === this.sel));
    const name = el("span", "palette-name");
    const b = el("b");
    b.append(...marked(r.name, h.marks.name));
    name.append(dot(r), b);
    row.append(name);
    const a = asideOf(h);
    if (a) {
      const meta = el("span", `palette-meta ${a.field}`);
      // A tilde shortens the path, so its marks no longer line up: plain then.
      const text = a.field === "path" ? this.tilde(a.text) : a.text;
      meta.append(...marked(text, a.field === "path" && text !== a.text ? undefined : a.at));
      row.append(meta);
    }
    const where = this.tilde(r.path);
    row.title = r.level ? `Hidden ${untilOf(r)}\n${where}` : where;
    // A session that needs you says so in words, not only by its dot's hue.
    const asks = !r.level && r.state === "needs_input";
    row.append(el("span", `palette-when${asks ? " asks" : ""}`, r.level ? untilShort(r) : `${asks ? "Needs you · " : ""}${ago(Date.now() - r.since)}`));
    row.addEventListener("mousemove", () => {
      if (this.sel !== i) { this.sel = i; this.selKey = r.key; this.draw(); }
    });
    row.addEventListener("click", () => { this.sel = i; this.selKey = r.key; void this.choose(false); });
    return row;
  }

  private drawPreview(h: Hit | undefined): void {
    if (!h) { this.preview.replaceChildren(); return; }
    const r = h.row;
    const head = el("div", "search-p-head");
    const t = el("b");
    t.append(...marked(r.name, h.marks.name));
    head.append(dot(r), t);
    const bits: Node[] = [head];
    const line = (label: string, text: string, f?: Field): HTMLElement | null => {
      if (!text) return null;
      const p = el("p", "search-p-line");
      p.append(el("span", "search-p-k", label));
      const v = el("span", "search-p-v");
      v.append(...marked(text, f && f !== "path" ? h.marks[f] : undefined));
      p.append(v);
      bits.push(p);
      return p;
    };
    // The question leads: it is why the session needs you.
    if (r.ask) {
      const q = el("blockquote", "search-p-ask");
      q.append(...marked(r.ask, h.marks.ask));
      bits.push(q);
    }
    const where = this.tilde(r.path);
    const state = line("state", `${r.level ? `hidden ${untilOf(r)} · ` : ""}${STATE_SAID[r.state] ?? r.state} · ${ago(Date.now() - r.since)}`);
    // Where it lives shows only when the query found it there; else it is the
    // state line's tooltip.
    if (h.marks.path?.length) line("where", where, "path");
    else if (state) state.title = where;
    line("branch", r.branch, "branch");
    const g = r.progress;
    if (g) {
      const at = g.n ? ` · ${g.open ? "on" : "next"} ${g.n} of ${g.total}${g.title ? `: ${g.title}` : ""}` : g.total ? ` · ${g.done} of ${g.total} done` : "";
      line("plan", `${g.slug}${g.phase ? ` · ${g.phase}` : ""}${at}`, g.slug === r.plan ? "plan" : undefined);
      if (g.total) bits.push(this.bar(g.done, g.total));
      if (g.failing) {
        const f = el("p", "search-p-fail");
        f.append(el("span", "search-p-k", "failing"), el("span", "search-p-v", g.failing));
        bits.push(f);
      }
    } else line("plan", r.plan, "plan");
    line("about", r.topic, "topic");
    if (r.ws) {
      if (!this.ex || this.ex.ws !== r.ws || this.ex.since !== r.since) this.askExchange(r.ws, r.since);
      const x = this.ex?.ws === r.ws ? this.ex.data : null;
      if (x) bits.push(this.exchangeEl(x));
    }
    // Then only what has something to say.
    if (r.family) bits.push(this.familyEl(r));
    if (r.pr) bits.push(this.prEl(r.pr));
    if (r.ws && r.panes.length > 1) bits.push(this.panesEl(r));
    // The terminal's last lines, unless the question already says it: a
    // waiting terminal shows that question again, with its own key hints.
    const tail = r.ask ? "" : tailOf(r.lines, 4);
    if (tail) bits.push(el("pre", "search-p-lines", tail));
    else if (!r.ws) bits.push(el("p", "search-p-none", "Nothing open here. ⌘↵ brings the worktree back."));
    this.preview.replaceChildren(...bits);
  }

  /** Ask for workspace `ws`'s last exchange, once at a time; the preview is
   *  drawn again when it comes, if that row is still the selected one. */
  private askExchange(ws: string, since: number): void {
    if (this.asking === ws) return;
    this.asking = ws;
    const done = (data: LastExchange | null) => {
      if (this.asking === ws) this.asking = "";
      // An answer for a row the selection has left is dropped: it would
      // push out the selected row's own.
      const h = this.shown[this.sel];
      if (h?.row.ws !== ws) return;
      const same = this.ex?.ws === ws && JSON.stringify(this.ex.data) === JSON.stringify(data);
      this.ex = { ws, since, data };
      // Drawn again only when it changed: a redraw drops a pane button's focus.
      if (!this.el.hidden && !same) this.drawPreview(h);
    };
    invoke<LastExchange | null>("session_last_exchange", { workspace: ws }).then(done, () => done(null));
  }

  /** The person's last prompt and Claude's last reply. */
  private exchangeEl(x: LastExchange): HTMLElement {
    const box = el("div", "search-p-ex");
    if (x.prompt) {
      const p = el("div", "search-p-ex-you");
      p.append(el("span", "search-p-k", "you"), el("p", "", x.prompt));
      box.append(p);
    }
    if (x.reply) {
      const c = el("div", "search-p-ex-claude");
      c.append(el("span", "search-p-k", "Claude"), el("p", "", x.reply));
      box.append(c);
    }
    return box;
  }

  /** done of total as a thin bar, for the eye; the line beside it says it in words. */
  private bar(done: number, total: number): HTMLElement {
    const b = el("div", done >= total ? "search-p-bar done" : "search-p-bar");
    b.setAttribute("aria-hidden", "true");
    const fill = el("i");
    fill.style.width = `${Math.round((100 * Math.min(done, total)) / total)}%`;
    b.append(fill);
    return b;
  }

  /** The PR (a link that opens in the browser), its state, CI and review,
   *  as crew-sync last published them. */
  private prEl(pr: Pr): HTMLElement {
    const p = el("p", "search-p-line search-p-pr");
    p.append(el("span", "search-p-k", "PR"));
    const v = el("span", "search-p-v");
    // Only a web link becomes a link; open_url checks it again.
    if (pr.n && /^https?:\/\/\S+$/i.test(pr.url)) {
      const a = el("a", "", `#${pr.n}`);
      a.href = pr.url;
      a.title = "Open the pull request in the browser";
      const open = (e: MouseEvent) => {
        e.preventDefault();
        void invoke("open_url", { url: pr.url }).catch((err) => say(String(err), undefined, true));
      };
      a.addEventListener("click", open);
      // A middle click must not navigate the page itself.
      a.addEventListener("auxclick", (e) => { if (e.button === 1) open(e); else e.preventDefault(); });
      v.append(a);
    } else if (pr.n) v.append(document.createTextNode(`#${pr.n}`));
    else v.append(document.createTextNode("none"));
    if (pr.n && pr.state) v.append(document.createTextNode(` · ${pr.state}`));
    if (pr.ci) v.append(document.createTextNode(" · CI "), el("span", `search-p-ci ${pr.ci}`, CI_SAID[pr.ci] ?? pr.ci));
    if (pr.review) v.append(document.createTextNode(` · ${REVIEW_SAID[pr.review] ?? pr.review}`));
    p.append(v);
    return p;
  }

  /** The family: its parent, then each member with its progress, this one marked. */
  private familyEl(r: Row): HTMLElement {
    const f = r.family!;
    const box = el("div", "search-p-fam");
    box.append(el("span", "search-p-k", "family"));
    const ul = el("ul");
    for (const m of f.members) {
      const li = el("li", m.slug === f.self ? "self" : "");
      li.append(el("span", "", m.slug + (m.slug === f.parent ? " (parent)" : "")), el("span", "search-p-fam-n", m.total ? `${m.done}/${m.total} · ${m.phase}` : m.phase));
      ul.append(li);
    }
    box.append(ul);
    return box;
  }

  /** Every pane in the workspace; a click shows that one. */
  private panesEl(r: Row): HTMLElement {
    const box = el("div", "search-p-panes");
    box.append(el("span", "search-p-k", "panes"));
    const ul = el("ul");
    for (const p of r.panes) {
      const b = el("button", `search-p-pane ${p.state}`);
      b.type = "button";
      b.title = "Show this pane";
      b.append(el("span", "search-p-who", p.who), el("span", "search-p-doing", STATE_SAID[p.doing] ?? p.doing));
      b.addEventListener("click", () => {
        this.close();
        this.onJump(r.ws, p.surface);
      });
      const li = el("li");
      li.append(b);
      ul.append(li);
    }
    box.append(ul);
    return box;
  }

  /** Enter: jump to the session (a tucked worktree with nothing open is
   *  brought back instead). `restore`: ⌘Enter, bring a tucked or muted one
   *  back, then jump when it has a session. */
  private async choose(restore: boolean): Promise<void> {
    const note = this.selNote();
    if (note) return this.jumpNote(note.note);
    const r = this.shown[this.sel]?.row;
    if (!r) return;
    if (r.tuckPath && (restore || !r.ws)) {
      try {
        say(await invoke<string>("tuck_restore", { path: r.tuckPath }));
      } catch (e) {
        say(String(e), undefined, true);
        return;
      }
    }
    this.close();
    if (r.ws) this.onJump(r.ws, r.pane);
  }

  private key(e: KeyboardEvent): void {
    e.stopPropagation(); // the views' keys stay out of the search box
    if (this.places.key(e)) e.preventDefault();
    else if (e.key === "Escape") {
      e.preventDefault();
      this.close();
    } else if (this.places.online) {
      // The rest of the keys here are the sessions'.
    } else if (e.key === "ArrowRight" && !e.metaKey && !e.altKey && !e.shiftKey && this.input.selectionStart === this.input.value.length) {
      // Tab is for the places, so → at the end of the words goes to these.
      const first = this.preview.querySelector<HTMLElement>("a, button");
      if (first) e.preventDefault();
      first?.focus();
    } else if (e.altKey && !e.metaKey && /^Digit[1-3]$/.test(e.code)) {
      // By code: ⌥1 types ¡ on a Mac, which must not reach the query.
      e.preventDefault();
      this.jumpStrip(Number(e.code.slice(5)));
    } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      this.sel = Math.max(0, Math.min(this.shown.length + this.notes.length - 1, this.sel + (e.key === "ArrowDown" ? 1 : -1)));
      this.selKey = this.keys()[this.sel] ?? "";
      this.draw();
    } else if (e.key === "Enter" && e.metaKey && e.shiftKey) {
      e.preventDefault();
      void (async () => {
        try {
          const n = await invoke<number>("tuck_unmute_all");
          say(n === 1 ? "1 workspace shown again" : `${n} workspaces shown again`);
        } catch (err) {
          say(String(err), undefined, true);
        }
      })();
    } else if (e.key === "Enter") {
      e.preventDefault();
      void this.choose(e.metaKey);
    }
  }
}
