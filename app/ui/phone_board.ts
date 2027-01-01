// The phone's home (plan phone-access): what needs the person, the longest
// wait open in place, then what works and what is done. A chat's question or
// permission is answered here; a terminal's is only text on its screen, so
// its row opens it. Rows are patched, never drawn again: focus, typed words
// and the scroll stay where the person left them.
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { lastingChoices, permissionChoices, questionsOf, toolDiff, toolSummary, type Ev } from "./chat_model";
import { ago, answerOf, Asks, blank, find, goOf, overWords, panesOf, pick, rowsOf, sections, sinceOf, title, worksSince, type Draft, type Pane, type Row } from "./phone_board_model";
import { arrange, button, el, icon, say } from "./phone_dom";
import { Offline, Unsure } from "./phone_ipc";

/** Follow a chat from now on: its hello says what waits. */
const FROM_NOW = Number.MAX_SAFE_INTEGER;
/** How long an answered row stays out of "needs you" while the board catches up. */
const SETTLE_MS = 15_000;
/** Whether Finished and idle is open, kept from one visit to the next. */
const REST = "regatta.phone.rest";

/** One chat this page listens to for its asks. */
type Heard = { asks: Asks; id: number | null; left: boolean };
/** Where an answer stands, for its button and the words under it. */
export type Standing = { sending: boolean; locked: boolean; note: string };
/** What became of a Go. */
type Went = { n: string; state: "sending" | "failed" | "lost" | "done"; why: string };

export class PhoneBoard {
  readonly el = el("section", "page");
  private readonly h1 = el("h1");
  private readonly over = el("p", "ans");
  private readonly search = el("input", "find");
  private readonly findBtn = button("ic", "", () => this.finding(!!this.search.hidden));
  private readonly none = el("p", "calm");
  private readonly needBox = el("div");
  private rest = localStorage.getItem(REST) === "open";
  private readonly restBtn = button("", "", () => {
    this.rest = !this.rest;
    localStorage.setItem(REST, this.rest ? "open" : "folded");
    this.draw();
  });
  private readonly secs = (["Went wrong", "Working", "Finished and idle"] as const).map((t) => {
    const s = el("section"), h = el("h2", "sec", t === "Finished and idle" ? "" : `${t} `), n = el("span"), rows = el("div");
    if (t === "Finished and idle") {
      this.restBtn.append(t, n, icon("down", 18));
      h.append(this.restBtn);
    } else h.append(n);
    s.append(h, rows);
    return { s, n, rows };
  });
  private readonly scroll = el("div", "scroll");
  private rows: Row[] = [];
  private panes: Pane[] = [];
  private loaded = false;
  private away = false;
  private open = "";
  /** The person folded the open ask, to see the rest: none opens by itself
   *  until they open one again, or nothing asks any more. */
  private folded = false;
  private readonly heard = new Map<string, Heard>();
  private readonly settled = new Map<string, number>();
  private readonly went = new Map<string, Went>();
  private readonly lines = new Map<string, Line>();
  private readonly cards = new Map<string, Card>();
  /** How many need the person, for the tab's count. */
  onNeed: (n: number) => void = () => {};
  /** The board was drawn again: what it says may have changed. */
  onDraw: () => void = () => {};
  go: (to: string) => void = () => {};

  constructor() {
    const top = el("header", "top"), make = button("ic", "", () => this.go("new"));
    this.h1.tabIndex = -1;
    this.findBtn.append(icon("search"));
    this.findBtn.setAttribute("aria-label", "Find a workspace");
    make.append(icon("plus"));
    make.setAttribute("aria-label", "New workspace");
    top.append(this.h1, this.search, this.findBtn, make);
    this.search.type = "search";
    this.search.placeholder = "Find a workspace";
    this.search.setAttribute("aria-label", "Find a workspace");
    this.search.enterKeyHint = "search";
    this.search.hidden = true;
    this.search.addEventListener("input", () => this.draw());
    this.search.addEventListener("keydown", (e) => {
      if (e.key === "Escape") this.finding(false);
      if (e.key === "Enter") this.search.blur();
    });
    this.over.setAttribute("role", "status");
    this.scroll.append(this.over, this.none, this.needBox, ...this.secs.map((s) => s.s));
    this.el.append(top, this.scroll);
    say(this.h1, "Regatta");
    say(this.none, "Asking your Mac what is going on.");
    this.secs.forEach((s) => (s.s.hidden = true));
  }

  async start(): Promise<void> {
    // The clock on each row.
    setInterval(() => this.draw(), 15_000);
    await listen<unknown>("hub:board", (e) => this.board(e.payload));
    await listen<unknown>("wall:frame", (e) => this.wall(e.payload));
  }

  /** The Mac can't be reached: what is here stays, and nothing can be sent. */
  offline(away: boolean): void {
    if (this.away === away) return;
    this.away = away;
    this.draw();
  }

  /** Whether there is a board to show at all. */
  get has(): boolean {
    return this.loaded;
  }

  row(id: string): Row | null {
    return this.rows.find((r) => r.id === id) ?? null;
  }

  panesIn(id: string): Pane[] {
    return this.panes.filter((p) => p.workspace === id);
  }

  /** The workspaces to switch between: who waits first. */
  order(): Row[] {
    const s = sections(this.rows, this.panes, () => false);
    return [...s.need, ...s.broken, ...s.working, ...s.rest];
  }

  /** Ask for all of it: on each new connection, for what was missed. */
  async load(): Promise<void> {
    const [b, w] = await Promise.all([invoke("board_state").catch(() => null), invoke("wall_frame").catch(() => null)]);
    if (w) this.wall(w);
    if (b) this.board(b);
  }

  private board(d: unknown): void {
    this.loaded = true;
    this.rows = rowsOf(d);
    for (const r of this.rows) {
      const w = this.went.get(r.id);
      if (r.kind !== "attend") {
        this.settled.delete(r.id);
        this.went.delete(r.id);
      } else if (w && w.n !== goOf(r)) this.went.delete(r.id);
      else if (w?.state === "lost" && !this.away) this.went.set(r.id, { ...w, state: "failed", why: "Your Mac didn't confirm it, and the board still shows it waiting." });
    }
    this.draw();
  }

  private wall(d: unknown): void {
    const was = JSON.stringify(this.panes);
    this.panes = panesOf(d);
    this.follow();
    if (JSON.stringify(this.panes) !== was) this.draw();
  }

  /** Listen to each chat that asks something, and to no other. */
  private follow(): void {
    const want = new Set(this.panes.filter((p) => p.chat && p.asks).map((p) => p.surface));
    const here = new Set(this.panes.map((p) => p.surface));
    for (const [s, h] of this.heard) {
      // One that still asks is heard to its end, unless its pane is gone.
      if (want.has(s) || (here.has(s) && h.asks.waiting.size)) continue;
      h.left = true;
      this.heard.delete(s);
      if (h.id !== null) void invoke("chat_detach", { id: h.id }).catch(() => {});
    }
    for (const surface of want) {
      if (this.heard.has(surface)) continue;
      const h: Heard = { asks: new Asks(), id: null, left: false };
      this.heard.set(surface, h);
      const onEvent = new Channel<unknown>((m) => {
        if (h.left) return;
        const news = h.asks.hear(m);
        // Its relay is gone. A new one in the same pane is heard afresh.
        if ((Array.isArray(m) ? m : [m]).some((l) => (l as { op?: string }).op === "relay_gone")) this.heard.delete(surface);
        if (news) this.draw();
      });
      invoke<number>("chat_attach", { surfaceId: surface, after: FROM_NOW, onEvent }).then((id) => {
        h.id = id;
        if (h.left) void invoke("chat_detach", { id }).catch(() => {});
      }, () => {
        // Asked again when the wall is next heard.
        if (this.heard.get(surface) === h) this.heard.delete(surface);
      });
    }
  }

  private asksOf(r: Row): { surface: string; asks: Asks }[] {
    return this.panes.filter((p) => p.workspace === r.id && this.heard.has(p.surface)).map((p) => ({ surface: p.surface, asks: this.heard.get(p.surface)!.asks }));
  }

  /** The ask of a workspace's chats to answer here: the one its card shows
   *  while that waits, else of the chat that has waited longest. */
  private askOf(r: Row): { surface: string; asks: Asks; id: string; ev: Ev } | null {
    const all = this.asksOf(r).flatMap(({ surface, asks }) => {
      const f = asks.first();
      return f ? [{ surface, asks, id: f[0], ev: f[1] }] : [];
    });
    const since = (s: string) => this.panes.find((p) => p.surface === s)?.since || Infinity;
    const shown = this.cards.get(r.id)?.of;
    return all.find((a) => a.surface === shown) ?? all.sort((a, b) => since(a.surface) - since(b.surface) || 0)[0] ?? null;
  }

  private finding(on: boolean): void {
    if (this.search.hidden === !on) return;
    this.search.hidden = !on;
    this.search.value = "";
    this.findBtn.replaceChildren(icon(on ? "close" : "search"));
    this.findBtn.setAttribute("aria-label", on ? "Stop finding" : "Find a workspace");
    this.scroll.scrollTop = 0;
    if (on) this.search.focus();
    this.draw();
  }

  // ---- drawing ----

  private draw(): void {
    const now = Date.now();
    if (!this.loaded) return;
    this.news();
    const finding = !this.search.hidden, looking = finding && this.search.value.trim() !== "";
    const done = (r: Row) => !this.askOf(r) && now - (this.settled.get(r.id) ?? 0) < SETTLE_MS;
    const all = sections(this.rows, this.panes, done);
    say(this.h1, title(all.need.length));
    this.onNeed(all.need.length);
    const s = looking ? sections(find(this.rows, this.search.value), this.panes, done) : all;
    const empty = looking && !s.need.length && !s.broken.length && !s.working.length && !s.rest.length;
    this.none.hidden = !empty && this.rows.length > 0;
    say(this.none, empty ? "No workspace matches." : "No workspaces yet. Make one with the plus.");
    // The open one stays open until it is over: a newer or older ask never
    // takes its place under a finger.
    if (!all.need.length) this.folded = false;
    if (!all.need.some((r) => r.id === this.open)) this.open = this.folded ? "" : all.need[0]?.id ?? "";
    const held = document.activeElement;
    // Finding shows every ask as a row: the open one is put back after, with
    // what was picked or typed in it.
    arrange(this.needBox, s.need.map((r) => (r.id === this.open && !finding ? this.card(r, now) : this.line(r, now, true))));
    for (const [i, rows] of [s.broken, s.working, s.rest].entries()) {
      this.secs[i].s.hidden = !rows.length;
      say(this.secs[i].n, String(rows.length));
      arrange(this.secs[i].rows, rows.map((r) => this.line(r, now, false)));
    }
    // What was looked for is never folded away.
    const rest = this.rest || looking;
    this.restBtn.setAttribute("aria-expanded", String(rest));
    this.restBtn.disabled = looking;
    this.secs[2].rows.hidden = !rest;
    const ids = new Set(this.rows.map((r) => r.id));
    // A row that went to another section keeps the focus it had.
    if (held instanceof HTMLElement && held !== document.activeElement && this.scroll.contains(held)) held.focus({ preventScroll: true });
    for (const m of [this.lines, this.cards]) for (const id of m.keys()) if (!ids.has(id)) m.delete(id);
    this.onDraw();
  }

  /** Say at the top what became of the last ask, once. */
  private news(): void {
    for (const r of this.rows) {
      for (const { asks } of this.asksOf(r)) {
        for (const [id, o] of asks.over) {
          const words = overWords(r.name, o), was = asks.told.get(id);
          if (was === words) continue;
          asks.told.set(id, words);
          // Its line can say more than was known when it was first told.
          if (was === undefined) this.tell(r, words);
          else if (this.over.textContent === was) say(this.over.lastElementChild!, words);
        }
      }
    }
  }

  /** Good news, at the top until the next. */
  say(words: string): void {
    this.over.replaceChildren(icon("tick", 18), el("span", "", words));
  }

  private tell(r: Row, words: string): void {
    this.say(words);
    this.settled.set(r.id, Date.now());
    const c = this.cards.get(r.id);
    // The next ask comes up where this one's button was: a second tap of the
    // same press must not answer it.
    if (this.open === r.id) {
      this.needBox.inert = true;
      setTimeout(() => (this.needBox.inert = false), 350);
      if (c?.el.contains(document.activeElement)) this.h1.focus();
    }
  }

  private line(r: Row, now: number, asks: boolean): HTMLElement {
    let l = this.lines.get(r.id);
    if (!l) this.lines.set(r.id, (l = new Line()));
    l.press = () => {
      if (!asks) return this.go(`ws/${r.id}`);
      this.open = r.id;
      this.folded = false;
      if (this.search.hidden) this.draw();
      else this.finding(false);
      const c = this.cards.get(r.id)?.el;
      c?.querySelector<HTMLElement>("h2")?.focus({ preventScroll: true });
      c?.scrollIntoView({ block: "nearest" });
    };
    const settled = r.kind === "attend" && !asks;
    l.set(r, asks, settled ? "answered" : this.stateWords(r, now, true), settled || (this.away && r.kind === "running"));
    return l.el;
  }

  /** How a workspace stands, and for how long when it waits or works. Under
   *  the heading Working, only for how long. */
  stateWords(r: Row, now: number, headed = false): string {
    const works = r.kind === "running" && !this.away ? worksSince(r, this.panes) : 0;
    if (works && r.badge === "working") return headed ? ago(now - works) : `working, ${ago(now - works)}`;
    const since = r.kind === "attend" ? sinceOf(r, this.panes) : 0;
    const badge = this.away && r.kind === "running" ? "was working" : r.badge || "idle";
    return since ? `${badge}, ${ago(now - since)}` : badge;
  }

  private card(r: Row, now: number): HTMLElement {
    let c = this.cards.get(r.id);
    if (!c) this.cards.set(r.id, (c = new Card()));
    const ask = this.askOf(r), go = goOf(r);
    c.set(r, this.stateWords(r, now), this.away, ask ? { of: ask.surface, id: ask.id, ev: ask.ev } : null, go);
    const terminal = this.panes.some((p) => p.workspace === r.id && p.asks && !p.chat);
    c.openWords = ask ? "Open the chat" : r.held ? "Open the workspace" : terminal ? "Answer in its terminal" : "Open the workspace";
    c.visit = () => this.go(`ws/${r.id}`);
    c.fold = () => {
      this.folded = true;
      this.open = "";
      this.draw();
      this.lines.get(r.id)?.el.focus({ preventScroll: true });
    };
    c.seePlan = () => this.go(r.slug ? `plan/${encodeURIComponent(r.id)}/${r.slug}` : `ws/${r.id}`);
    c.send = (draft) => ask && void this.answer(ask, draft);
    c.start = () => void this.startGo(r, go);
    const s = ask?.asks.sent.get(ask.id);
    c.state(s ? { sending: s.state === "sending", locked: s.state === "sending" || s.state === "lost", note: noteOf(s.state, s.why) } : this.goState(r.id));
    return c.el;
  }

  /** How the Go given to a workspace stands, or null when none was. */
  goState(id: string): Standing | null {
    const w = this.went.get(id);
    return w ? { sending: w.state === "sending", locked: w.state !== "failed", note: noteOf(w.state === "done" ? "sending" : w.state, w.why) } : null;
  }

  // ---- answering ----

  private async answer(ask: { surface: string; asks: Asks; id: string; ev: Ev }, draft: Draft): Promise<void> {
    const a = answerOf(ask.ev, draft), was = ask.asks.sent.get(ask.id)?.state;
    if (!a || this.away || was === "sending" || was === "lost") return;
    ask.asks.sending(ask.id, a.words);
    this.draw();
    try {
      await invoke("chat_answer", { surfaceId: ask.surface, requestId: ask.id, response: a.response, by: "phone" });
      ask.asks.delivered(ask.id);
    } catch (e) {
      ask.asks.failed(ask.id, wordsOf(e), e instanceof Unsure);
    }
    this.draw();
  }

  /** The person's go on an increment: only this button gives one. */
  async startGo(r: Row, n: string): Promise<void> {
    const was = this.went.get(r.id)?.state;
    if (!n || this.away || was === "sending" || was === "lost" || was === "done") return;
    this.went.set(r.id, { n, state: "sending", why: "" });
    this.draw();
    try {
      const a = await invoke<{ ok: boolean; detail?: string }>("board_act", { action: "go", row: r.id, extra: n });
      if (!a.ok) throw new Error(`Your Mac refused it: ${a.detail || "no reason given"}.`);
      this.went.set(r.id, { n, state: "done", why: "" });
      this.tell(r, `${r.name}: started increment ${n}`);
    } catch (e) {
      this.went.set(r.id, { n, state: e instanceof Unsure ? "lost" : "failed", why: wordsOf(e) });
    }
    this.draw();
  }
}

/** A plan's Go, pinned under whatever shows: apart from the composer, so
 *  nothing typed there is one. */
export class GoBar {
  readonly el = el("div", "gobar");
  private readonly text = el("p");
  private readonly btn = button("go", "", () => this.btn.getAttribute("aria-disabled") !== "true" && this.press());
  private readonly note = el("p", "note");
  private row: Row | null = null;

  constructor(private readonly board: PhoneBoard) {
    this.note.setAttribute("role", "status");
    this.el.append(this.text, this.btn, this.note);
  }

  draw(r: Row | null, away: boolean): void {
    const n = r?.kind === "attend" ? goOf(r) : "", s = r && this.board.goState(r.id);
    this.row = r;
    this.el.hidden = !n;
    if (!n) return;
    say(this.text, r!.said || `Increment ${n} is ready.`);
    this.btn.setAttribute("aria-disabled", String(away || !!s?.locked));
    say(this.btn, buttonWords(away, s, `Go on increment ${n}`));
    this.note.hidden = !s?.note;
    say(this.note, s?.note ?? "");
  }

  private press(): void {
    if (this.row) void this.board.startGo(this.row, goOf(this.row));
  }
}

/** What an answer's button says. */
export function buttonWords(away: boolean, s: Standing | null, words: string): string {
  return away ? "Can't send until your Mac is back" : s?.sending ? "Sending…" : s?.locked ? "Waiting for your Mac" : s?.note ? "Send again" : words;
}

const wordsOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function noteOf(state: string, why = ""): string {
  switch (state) {
    case "sending": return "";
    case "lost": return "The connection dropped before your Mac confirmed this. Checking when it is back.";
    case "missed": return "Your answer didn't arrive. Send it again.";
    default: return why === new Offline().message ? "Not sent. Your Mac can't be reached." : `Not sent. ${why}`;
  }
}

/** A workspace's row. */
export class Line {
  readonly el = el("button", "ws");
  private readonly flag = el("i", "flag");
  private readonly name = el("b");
  private readonly st = el("span", "st");
  private readonly said = el("p");
  private readonly down = icon("down", 18);
  press: () => void = () => {};

  constructor() {
    this.el.type = "button";
    const r = el("span", "r");
    r.append(this.flag, this.name, this.st, this.down);
    this.el.append(r, this.said);
    this.el.addEventListener("click", () => this.press());
  }

  set(r: Row, asks: boolean, state: string, quiet: boolean): void {
    this.flag.style.setProperty("--w", r.color || "var(--role-edge)");
    say(this.name, r.name);
    say(this.st, state);
    this.st.dataset.kind = quiet ? "quiet" : r.kind;
    say(this.said, r.said);
    this.said.hidden = !r.said || (!asks && (r.kind === "done" || r.kind === "quiet"));
    this.down.style.display = asks ? "" : "none";
    if (asks) this.el.setAttribute("aria-expanded", "false");
    else this.el.removeAttribute("aria-expanded");
  }
}

/** The open ask: the workspace, what it asks, and the answer. Its body is
 *  built once for each ask, and patched from then on. */
class Card {
  readonly el = el("article", "askbox ask");
  private readonly flag = el("i", "flag");
  private readonly name = el("b");
  private readonly st = el("span", "st");
  private readonly body = el("div");
  private readonly note = el("p", "note");
  private readonly openBtn = button("txt", "", () => this.visit());
  /** The same, in the header, when the answer is given here: one tap away
   *  however long the ask is. */
  private readonly openIc = button("ic", "", () => this.visit());
  /** What else can be done, in one row under the answer. */
  private readonly acts = el("div", "acts");
  private ok: HTMLButtonElement | null = null;
  private okWords = () => "Answer";
  private inputs: (HTMLButtonElement | HTMLTextAreaElement)[] = [];
  private sync: () => void = () => {};
  private built = "";
  /** The chat whose ask it shows. */
  of = "";
  private draft = blank();
  private away = false;
  private now: Standing | null = null;
  openWords = "";
  visit: () => void = () => {};
  fold: () => void = () => {};
  seePlan: () => void = () => {};
  send: (d: Draft) => void = () => {};
  start: () => void = () => {};

  constructor() {
    const who = button("who", "", () => this.fold());
    who.setAttribute("aria-expanded", "true");
    who.append(this.flag, this.name, this.st, icon("up", 18));
    this.openIc.append(icon("chat", 20));
    const head = el("div", "ask-head");
    head.append(who, this.openIc);
    this.note.setAttribute("role", "status");
    this.el.append(head, this.body);
  }

  set(r: Row, state: string, away: boolean, ask: { of: string; id: string; ev: Ev } | null, go: string): void {
    this.flag.style.setProperty("--w", r.color || "var(--role-edge)");
    say(this.name, r.name);
    say(this.st, state);
    this.st.dataset.kind = r.kind;
    this.away = away;
    this.of = ask?.of ?? "";
    // Its own words can change under an ask that is only told, not answered here.
    // An ask's id is its chat's own: two chats, or one that started again, can
    // use the same. What shows is always what the button answers.
    const key = ask ? `ask ${ask.of} ${ask.id} ${JSON.stringify([ask.ev.kind, ask.ev.tool, ask.ev.input])}` : go ? `go ${go} ${r.said}` : `told ${r.said} ${r.held?.command ?? ""}`;
    if (key === this.built) return;
    const had = this.body.contains(document.activeElement);
    this.built = key;
    this.draft = blank();
    this.inputs = [];
    this.ok = null;
    this.sync = () => {};
    this.body.replaceChildren();
    this.acts.replaceChildren();
    if (ask?.ev.kind === "permission") this.permission(ask.ev);
    else if (ask) this.questions(ask.ev);
    else {
      this.heading(r.held ? "A command is held for your OK" : go ? `Start increment ${go}?` : r.said || "It needs you.");
      if (r.held) this.body.append(el("p", "why", r.held.reason), el("pre", "cmd", r.held.command));
      else if (go) {
        this.body.append(el("p", "why", r.said));
        this.submit(() => `Go on increment ${go}`, () => this.start());
      }
    }
    if (go && !ask) this.acts.append(button("txt", "See the plan", () => this.seePlan()));
    this.openIc.hidden = !ask;
    if (!ask) this.acts.append(this.openBtn);
    this.body.append(this.note);
    if (this.acts.childElementCount) this.body.append(this.acts);
    if (had) this.body.querySelector<HTMLElement>("h2")?.focus({ preventScroll: true });
  }

  /** What became of the answer, and which controls that leaves. */
  state(s: Standing | null): void {
    this.now = s;
    say(this.openBtn, this.openWords);
    this.openIc.setAttribute("aria-label", this.openWords);
    this.note.hidden = !s?.note;
    say(this.note, s?.note ?? "");
    this.refresh();
  }

  private refresh(): void {
    const locked = this.away || !!this.now?.locked;
    for (const i of this.inputs) i.disabled = locked;
    this.sync();
    if (!this.ok) return;
    // aria-disabled, so the button keeps the focus while it sends.
    const ready = !locked && this.ok.dataset.ready !== "no";
    this.ok.setAttribute("aria-disabled", String(!ready));
    say(this.ok, buttonWords(this.away, this.now, this.okWords()));
  }

  private heading(words: string): void {
    const h = el("h2", "", words);
    h.tabIndex = -1;
    this.body.append(h);
  }

  private submit(words: () => string, press: () => void): void {
    this.okWords = words;
    this.ok = button("go", "", () => this.ok!.getAttribute("aria-disabled") !== "true" && press());
    this.body.append(this.ok);
  }

  private option(label: string, detail: string, multi: boolean, press: () => void): HTMLButtonElement {
    const b = button("opt", "", () => {
      press();
      this.refresh();
    });
    b.append(el("b", "", label));
    if (detail) b.append(el("span", "", detail));
    b.setAttribute("role", multi ? "checkbox" : "radio");
    this.inputs.push(b);
    return b;
  }

  private permission(ev: Ev): void {
    const input = (ev.input ?? {}) as Record<string, unknown>, tool = String(ev.tool ?? "");
    this.heading(tool === "Bash" ? "Run this command?" : `Allow ${tool}?`);
    if (ev.description) this.body.append(el("p", "why", String(ev.description)));
    // All of it: nobody should allow what they were not shown.
    const what = tool === "Bash" ? String(input.command ?? "") : toolSummary(tool, input);
    if (what) this.body.append(el("pre", "cmd", what));
    const diff = toolDiff(tool, input);
    if (diff) {
      const d = el("pre", "cmd diff");
      for (const l of diff.lines) d.append(el("span", l.t, `${l.t === "add" ? "+" : l.t === "del" ? "-" : " "} ${l.s}\n`));
      if (diff.more) d.append(el("span", "ctx", `${diff.more} more lines: open the chat to read them`));
      this.body.append(d);
    }
    const choices = permissionChoices(ev), box = el("div");
    box.setAttribute("role", "radiogroup");
    box.setAttribute("aria-label", "Your answer");
    const opts = choices.map((c, i) => this.option(c.label, c.detail, false, () => (this.draft.choice = i)));
    box.append(...opts);
    const lasting = lastingChoices(choices).map((c) => opts[choices.indexOf(c)]);
    if (lasting.length) {
      for (const o of lasting) o.hidden = true;
      const more = button("opt", "", () => {
        for (const o of lasting) o.hidden = false;
        more.remove();
        lasting[0].focus({ preventScroll: true });
      });
      more.append(el("b", "", "Always allow…"), el("span", "", `${lasting.length} choices`));
      more.setAttribute("aria-expanded", "false");
      this.inputs.push(more);
      lasting[0].before(more);
    }
    const why = el("textarea", "own");
    why.rows = 2;
    why.placeholder = "Why not, for Claude (optional)";
    why.setAttribute("aria-label", "Why not, for Claude");
    why.addEventListener("input", () => (this.draft.reason = why.value));
    this.inputs.push(why);
    this.body.append(box, why);
    this.sync = () => {
      opts.forEach((o, i) => o.setAttribute("aria-checked", String(this.draft.choice === i)));
      why.hidden = !choices[this.draft.choice]?.deny;
      this.ok!.dataset.ready = answerOf(ev, this.draft) ? "yes" : "no";
    };
    this.submit(() => choices[this.draft.choice]?.label ?? "Pick an answer", () => this.send(this.draft));
  }

  private questions(ev: Ev): void {
    const syncs: (() => void)[] = [], qs = questionsOf(ev);
    for (const q of qs) {
      this.heading(q.question || "Claude asks a question");
      if (q.multi) this.body.append(el("p", "why", "Pick any that apply."));
      const box = el("div");
      box.setAttribute("role", q.multi ? "group" : "radiogroup");
      box.setAttribute("aria-label", q.question);
      const own = el("textarea", "own");
      own.rows = 2;
      own.placeholder = "Your own answer";
      own.setAttribute("aria-label", `Your own answer to: ${q.question}`);
      own.hidden = true;
      own.addEventListener("input", () => {
        this.draft.own[q.question] = own.value;
        if (!q.multi && own.value.trim()) delete this.draft.picks[q.question];
        this.refresh();
      });
      const opts = q.options.map((o) => [o.label, this.option(o.label, o.description, q.multi, () => {
        pick(this.draft, q, o.label);
        // One answer: the typed one is out, and its words leave with it.
        if (!q.multi) own.value = "";
      })] as const);
      const words = button("txt", "Answer in your own words", () => {
        own.hidden = false;
        words.hidden = true;
        own.focus();
      });
      this.inputs.push(own, words);
      box.append(...opts.map(([, b]) => b));
      this.body.append(box, own);
      // Beside the way to the chat, when it can only mean this question.
      (qs.length === 1 ? this.acts : this.body).append(words);
      syncs.push(() => {
        for (const [label, b] of opts) b.setAttribute("aria-checked", String((this.draft.picks[q.question] ?? []).includes(label)));
      });
    }
    this.sync = () => {
      syncs.forEach((f) => f());
      this.ok!.dataset.ready = answerOf(ev, this.draft) ? "yes" : "no";
    };
    this.submit(() => {
      const a = answerOf(ev, this.draft);
      return !a ? (qs.length > 1 ? "Answer each question" : "Pick an answer") : qs.length === 1 && a.words.length <= 24 ? `Answer ${a.words}` : "Send the answer";
    }, () => this.send(this.draft));
  }
}
