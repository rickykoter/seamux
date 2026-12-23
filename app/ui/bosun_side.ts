// The Bosun's side column: a link followed in the Bosun (its terminal, its
// chat, an answer's sources) opens here, beside it, so the answer stays in
// view. The Dock's own column (sheet.ts) is a workspace's; this one belongs
// to the Bosun and moves with it between the ⌘5 tab and the ⌘B drop-down.
import { awayLabel, openElsewhere, type Away } from "./panelinks";
import { fileBody, pageBody, webBody, webLabel } from "./page_body";
import { bareOf, dockSheet, framedLinks, pageAway, type Page, type PageHost, type Shown } from "./sheet";
import { splitter } from "./splitter";
import { say } from "./tuck";

/** Pages kept open at once: each frame holds its scripts and memory. */
const KEEP = 8;

type Tab = {
  key: string;
  label: string;
  el: HTMLElement;
  /** Where the bar's icon sends it; null when its own bar has that (a web page). */
  away: Away | null;
  /** Open the same thing in the Dock's side column. */
  dock: (h: PageHost, place: { workspace?: string; dir?: string }) => void;
  target: { page?: string; file?: string };
  /** The page's address, query and all: another query loads it again. */
  at?: string;
};

const PATHS = {
  // A box with an arrow leaving it: out of the app.
  away: ["M6.5 2H10v3.5M10 2 5.5 6.5", "M8.5 7.5V10h-6.5V3.5H4.5"],
  // Two columns, the right one filled: the Dock's side column.
  dock: ["M1.5 2h9v8h-9z", "M7 2v8M8.7 4.2v3.6"],
  x: ["M3 3l6 6M9 3 3 9"],
};

function iconBtn(name: keyof typeof PATHS, title: string, run: () => void): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = "bosun-side-btn";
  b.title = title;
  b.setAttribute("aria-label", title);
  const s = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  s.setAttribute("viewBox", "0 0 12 12");
  s.setAttribute("aria-hidden", "true");
  for (const d of PATHS[name]) {
    const p = document.createElementNS("http://www.w3.org/2000/svg", "path");
    p.setAttribute("d", d);
    s.append(p);
  }
  b.append(s);
  b.addEventListener("click", run);
  return b;
}

export class BosunSide implements PageHost {
  readonly el = document.createElement("aside");
  private grip = document.createElement("div");
  private strip = document.createElement("div");
  private stack = document.createElement("div");
  private tabs: Tab[] = [];
  private active = "";
  /** The row the Bosun shows in, the tab's or the drop-down's. */
  private row: HTMLElement | null = null;
  private awayBtn = iconBtn("away", "", () => this.goAway());
  private dockBtn = iconBtn("dock", "Open in the Dock", () => this.toDock());

  /** `back` puts the focus in the Bosun when the column closes. */
  constructor(private back: () => void) {
    this.el.className = "bosun-side";
    this.el.setAttribute("aria-label", "Pages opened from the Bosun");
    this.grip.className = "bosun-side-grip";
    this.strip.className = "bosun-side-tabs";
    this.strip.setAttribute("role", "group");
    this.strip.setAttribute("aria-label", "Open pages");
    this.stack.className = "bosun-side-stack";
    const bar = document.createElement("div");
    bar.className = "bosun-side-bar";
    bar.append(this.strip, this.awayBtn, this.dockBtn, iconBtn("x", "Close the side column (Esc)", () => this.closeAll()));
    this.el.append(bar, this.stack);
    this.el.hidden = this.grip.hidden = true;
    // It grows to the left, so ← widens it: the step is negative.
    splitter(this.grip, {
      zone: "bosun-side", axis: "x", from: (x) => window.innerWidth - x, min: 280, max: 1600, initial: 520, step: -24,
      apply: (v) => this.el.style.setProperty("--bosun-side-w", `${v}px`),
      label: "The Bosun's side column", measure: () => this.el.offsetWidth,
    });
    this.el.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || e.defaultPrevented) return;
      e.preventDefault();
      e.stopPropagation();
      this.closeAll();
    });
    framedLinks(this.stack, (m) => this.notice(m));
    // A seamux page's first word: say this column takes its links to other
    // seamux pages, so each opens as a tab here (nav.js, as sheet.ts does).
    window.addEventListener("message", (e) => {
      const d = e.data as { seamux?: unknown; load?: unknown } | null;
      if (!d || typeof d !== "object" || d.seamux !== "at" || d.load !== true) return;
      const f = this.tabs.find((t) => t.at !== undefined && t.el.querySelector("iframe")?.contentWindow === e.source)?.el.querySelector("iframe");
      if (f && e.origin === new URL(f.src, location.href).origin) f.contentWindow?.postMessage({ seamux: "tabs" }, e.origin);
    });
  }

  /** Go to the end of `row`, where the Bosun now shows. A frame put
   *  elsewhere in the page loads again and loses what was typed in it, so
   *  with pages open it moves only where the webview can move them live
   *  (moveBefore); else it waits in its row until a link opens (put). */
  moveTo(row: HTMLElement): void {
    this.row = row;
    if (this.el.parentElement === row) return;
    if (!this.tabs.length) return this.settle();
    const live = row as HTMLElement & { moveBefore?: (n: Node, before: Node | null) => void };
    try {
      live.moveBefore?.(this.grip, null);
      live.moveBefore?.(this.el, null);
    } catch {
      /* one of the rows is off the page: it stays where it is */
    }
  }

  private settle(): void {
    if (this.row && this.el.parentElement !== this.row) this.row.append(this.grip, this.el);
  }

  show(s: Shown, away: Away | null): void {
    const file = away?.kind === "file" ? away.path : undefined;
    const box = this.box();
    fileBody(box, s);
    this.put({ key: `file:${file ?? s.title}`, label: s.title, el: box, away, target: { file }, dock: (h, p) => h.show(s, away, p) });
  }

  openWeb(url: string, _place: { workspace?: string; dir?: string } = {}, title = "", sandbox?: string): void {
    const label = title || webLabel(url);
    const box = this.box();
    webBody(box, url, label, sandbox);
    this.put({ key: `web:${url}`, label, el: box, away: null, target: {}, dock: (h, p) => h.openWeb(url, p, title, sandbox) });
  }

  async open(p: Page): Promise<void> {
    const key = bareOf(p.path);
    const had = this.tabs.find((t) => t.key === key);
    // The page is up already: show it as it was left.
    if (had && had.at === p.path && !had.el.dataset.failed) {
      this.settle();
      return this.select(key);
    }
    const box = this.box();
    const label = p.title || key;
    pageBody(box, p.path, key, label, () => void this.open(p));
    this.put({ key, label, el: box, at: p.path, away: pageAway(p), target: { page: p.path }, dock: (h, place) => void h.open({ path: p.path, title: p.title, ...place }) });
  }

  notice(text: string): void {
    say(text);
  }

  private box(): HTMLElement {
    const b = document.createElement("div");
    b.className = "sheet-pane";
    return b;
  }

  /** Add a tab, in the place of one with the same key. */
  private put(t: Tab): void {
    this.settle();
    const i = this.tabs.findIndex((x) => x.key === t.key);
    if (i >= 0) {
      this.tabs[i].el.remove();
      this.tabs[i] = t;
    } else this.tabs.push(t);
    while (this.tabs.length > KEEP) this.tabs.shift()!.el.remove();
    this.stack.append(t.el);
    this.select(t.key);
  }

  private select(key: string): void {
    this.active = key;
    for (const t of this.tabs) t.el.hidden = t.key !== key;
    this.el.hidden = this.grip.hidden = !this.tabs.length;
    this.draw();
  }

  private close(key: string, back = true): void {
    const i = this.tabs.findIndex((t) => t.key === key);
    if (i < 0) return;
    this.tabs.splice(i, 1)[0].el.remove();
    if (!this.tabs.length) return this.closeAll(back);
    this.select(this.active === key ? this.tabs[Math.min(i, this.tabs.length - 1)].key : this.active);
    if (back) this.strip.querySelector<HTMLElement>(".on .bosun-side-name")?.focus();
  }

  private closeAll(back = true): void {
    for (const t of this.tabs) t.el.remove();
    this.tabs = [];
    this.select("");
    this.settle();
    if (back) this.back();
  }

  private shown(): Tab | undefined {
    return this.tabs.find((t) => t.key === this.active);
  }

  private goAway(): void {
    const t = this.shown();
    if (t?.away) void openElsewhere(t.away).catch((e) => this.notice(`${t.label} could not open elsewhere: ${String(e)}`));
  }

  /** To the Dock's side column, in the workspace the page belongs to, else
   *  the one the Dock shows (the Bosun's own is on no row). */
  private toDock(): void {
    const t = this.shown();
    const to = t && dockSheet({}, t.target);
    if (!t || !to) return;
    // The focus is the Dock's now.
    this.close(t.key, false);
    t.dock(to.sheet, to.place);
  }

  private draw(): void {
    this.strip.replaceChildren(
      ...this.tabs.map((t) => {
        const d = document.createElement("div");
        const on = t.key === this.active;
        d.className = `bosun-side-tab${on ? " on" : ""}`;
        const name = document.createElement("button");
        name.type = "button";
        name.className = "bosun-side-name";
        name.textContent = name.title = t.label;
        name.setAttribute("aria-pressed", String(on));
        name.addEventListener("click", () => {
          this.select(t.key);
          this.strip.querySelector<HTMLElement>(".on .bosun-side-name")?.focus();
        });
        d.append(name, iconBtn("x", `Close ${t.label}`, () => this.close(t.key)));
        return d;
      }),
    );
    this.strip.querySelector(".on")?.scrollIntoView({ block: "nearest", inline: "nearest" });
    const label = awayLabel(this.shown()?.away ?? null);
    this.awayBtn.hidden = !label;
    this.awayBtn.title = label;
    this.awayBtn.setAttribute("aria-label", label);
  }
}
