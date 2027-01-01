// The board, drawn in the app's own page: crew/board's page and scripts, the
// same ones a browser gets at /board, mounted in a shadow root so its styles
// and the app's cannot meet. The hub builds the board (hub:board); a click
// goes to board_act, as /do would take it; and what a frame would post to the
// app goes straight to the Dock's handler.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import page from "../../crew/board/board.html?raw";
import "../../crew/board/render.js";
import "../../crew/board/intent.js";
import { shadowCss, takeApart } from "./boardcss";
import { act, onBoard, parse, PINS_KEY, type Pin } from "./pins";

type Render = (d: unknown, env: { root: ShadowRoot; host: HTMLElement; app: true; pins: string[] }) => void;
type Act = { ok: boolean; detail?: string };
type Intent = (cfg: {
  port: number; token: string; parents: string[]; root: ShadowRoot; mount: HTMLElement;
  app: { tell: (msg: unknown) => void; act: (a: string, r: string, x: string) => Promise<Act>; listen: (fn: (d: unknown) => void) => void };
}) => void;

const g = globalThis as unknown as { __boardRender: Render; __boardIntent: Intent };

export type BoardSummary = {
  need: string;
  on: boolean;
  tally: { kind: string; text: string; title: string }[];
  fold: "collapse" | "expand" | null;
};

/** The app's own rules for the board, after the page's: the headline row
 *  and the fold-all button show in the Dock's band (dock.ts), so the board's
 *  header is the shelf, and the cat's words only while it has some (or the
 *  board's time has gone stale). The browser's /board keeps its own. */
const IN_APP = `
.hud,#foldall{display:none!important}
/* In the Dock the sprite sits still: an app watched all day keeps motion for
   news. Its moods hold their resting frames, the stars hold, and a reaction
   (a hop when something finishes, a perk when a card needs you) still plays
   once, by its own more specific rule. The browser's /board keeps its whimsy. */
#cat.nap .body,#cat.pace .body,#cat.swat .body,#cat.pace,#cat.pace .facing,#cat.nap .zz,
#cat.nap.hop .zz,#cat.nap.perk .zz,#cat.nap.stretch .zz,#shelf[data-sky=night] .stars,
.row.attend .chip.pri::after,.row.running>.top>.dial.pending{animation:none;will-change:auto}
.row.running>.top>.dial.pending .arc{display:none}
:host([data-app-state="hidden"]) *,:host([data-app-state="hidden"]) *::before,:host([data-app-state="hidden"]) *::after,
:host([data-app-state="inactive"]) *,:host([data-app-state="inactive"]) *::before,:host([data-app-state="inactive"]) *::after{animation-play-state:paused!important}
@media (prefers-reduced-motion:no-preference){
#cat.nap.hop .body,#cat.pace.hop .body,#cat.swat.hop .body{animation:sp-hop 1.6s steps(1,end) 1}
#cat.nap.perk .body,#cat.pace.perk .body,#cat.swat.perk .body{animation:sp-perk 1.2s steps(1,end) 1}
#cat.nap.stretch .body,#cat.pace.stretch .body,#cat.swat.stretch .body{animation:sp-stretch 2.4s steps(1,end) 1}
}
.hud2:not(:has(#says:not(:empty),#stamp.stale)){display:none}
header{padding-bottom:0}
/* With the shelf at the foot, the header is only the cat's words: gone while it has none. */
header:not(:has(#says:not(:empty),#stamp.stale)){display:none}
#board-body{padding-top:6px}
/* The cat tells the news. Its shelf sits at the column's foot (the
   constructor moves it there), and the newest note is its speech bubble in
   two lines: the tier's dot, what happened, when and how many more, then
   what the note says (a note about the open workspace gives way, render.js). The
   list opens upward from it. No news, no bubble: the shelf alone. */
#foot{position:sticky;bottom:0;z-index:5;margin:auto -11px -11px;background:var(--bg);border-top:1px solid var(--line)}
#foot #shelf{margin:0;height:36px;box-shadow:none}
/* A ledge under the cat, so it sits on something and not on the window's edge. */
#foot #shelf::after{content:"";position:absolute;left:0;right:0;bottom:0;height:5px;z-index:1;
  background:var(--shelf);border-top:1px solid var(--shelf-edge)}
#foot #cat{bottom:5px;z-index:2}
:host([data-density="touch"]) #foot #shelf{height:44px}
#foot #news{position:static;margin:0;padding:6px 8px 7px;border-top:0;max-height:none;overflow:visible;background:none}
#foot #news summary{position:relative;align-items:flex-start;gap:7px;padding:4px 10px;min-height:28px;box-sizing:border-box;
  background:var(--bg1);border:1px solid var(--line2);border-radius:9px;color:var(--fg2)}
#foot #news summary::after{content:"";position:absolute;left:18px;bottom:-5px;width:8px;height:8px;
  background:var(--bg1);border:solid var(--line2);border-width:0 1px 1px 0;transform:rotate(45deg)}
#foot #news summary:hover{border-color:var(--edge)}
#foot #news summary:focus-visible{outline:2px solid var(--focus);outline-offset:2px}
#foot #news summary::before{content:"\\25B4";order:9;align-self:flex-start}
#foot #news[open] summary::before{content:"\\25BE"}
#foot #news-ttl{width:8px;height:8px;margin:5px 0 0;align-self:flex-start;border-radius:50%;background:var(--quiet)}
#foot #news-ttl svg{display:none}
#foot #news[data-tier=attend] #news-ttl{background:var(--attend)}
#foot #news[data-tier=wilt] #news-ttl{background:var(--wilt)}
#foot #news[data-tier=done] #news-ttl{background:var(--done)}
/* Two lines, each cut on its own: what happened, then what it says. */
/* A grid: the dot, what happened, its time, the count and the caret on the
   first row; what the note says on the second, under all of them, so the
   clock never takes its room. Each row is cut on its own. */
#foot #news summary{display:grid;grid-template-columns:8px minmax(0,1fr) auto auto auto auto;column-gap:7px;row-gap:1px;
  align-items:baseline;isolation:isolate}
#foot #news summary::before{grid-column:6;grid-row:1}
#foot #news-ttl{grid-column:1;grid-row:1;align-self:center}
#foot #news-lede{display:contents}
#foot #news[open] #news-lede{display:none}
#foot #news-lede br{display:none}
#foot #news-lede b{grid-column:2;grid-row:1;color:var(--fg);min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#foot #news-lede .nb{grid-column:2/-1;grid-row:2;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#foot #news-at{grid-column:3;grid-row:1}
#foot #news-new{grid-column:4;grid-row:1}
#foot #news-more{grid-column:5;grid-row:1}
#foot #news-at,#foot #news-more{display:inline;flex:none;white-space:nowrap;font-size:var(--fs-2)}
#foot #news-at{color:var(--grey);font-family:ui-monospace,SFMono-Regular,Menlo,monospace}
#foot #news-more{color:var(--fg2);font-weight:600}
#foot #news-more:empty,#foot #news-at:empty{display:none}
/* Open, the list says it all: the bubble is its close button. */
#foot #news[open] #news-at{display:none}
#foot #news[open] #news-more{display:inline;grid-column:2/6;font-size:0}
#foot #news[open] #news-more::before{content:"Hide notifications";font-size:var(--fs-2);font-weight:500;color:var(--fg2)}
#foot #news-body{position:absolute;left:8px;right:8px;bottom:100%;margin-bottom:4px;max-height:45vh;overflow:auto;
  box-sizing:border-box;padding:8px 8px 4px;background:var(--bg);border:1px solid var(--line2);border-radius:9px;
  box-shadow:0 -10px 28px var(--shade,rgba(0,0,0,.3))}
@media (prefers-reduced-motion:no-preference){
#foot #news[open] #news-body{animation:news-up 160ms cubic-bezier(.23,1,.32,1);transform-origin:bottom center}
#foot #news summary{transition:transform 100ms cubic-bezier(.23,1,.32,1)}
#foot #news summary:active{transform:scale(.98)}
@keyframes news-up{from{opacity:0;transform:translateY(4px) scale(.98)}}
}
:host([data-density="touch"]) #foot #news summary{min-height:44px}
`;

export class Board {
  readonly el = document.createElement("div");
  private root: ShadowRoot;
  private body: HTMLElement;
  private hear: ((d: unknown) => void) | null = null;
  /** The last board the hub built: a pin redraws from it at once. */
  private last: unknown = null;
  private pins: Pin[] = [];
  /** What the board says to the app, as a frame's postMessage would. */
  onMessage: (d: Record<string, unknown>) => void = () => {};
  /** The board's headline changed (how many need you, the tally, whether
   *  any card folds): the Dock draws them in its band (dock.ts). */
  onSummary: (s: BoardSummary) => void = () => {};

  constructor() {
    this.el.className = "dock-board-host";
    this.root = this.el.attachShadow({ mode: "open" });
    const { css, body } = takeApart(page);
    const style = document.createElement("style");
    style.textContent = shadowCss(css) + "\n:host{display:block;overflow:auto;height:100%;contain:layout style paint}" + IN_APP;
    this.body = document.createElement("div");
    this.body.id = "board-body";
    this.body.innerHTML = body;
    this.root.append(style, this.body);
    // The cat tells the news: its shelf leaves the header for the column's
    // foot, under the news line (IN_APP draws the line as its speech bubble).
    // The scripts find both by id, so the move changes nothing they do.
    const news = this.body.querySelector("#news"), shelf = this.body.querySelector("#shelf");
    if (news && shelf) {
      const foot = document.createElement("div");
      foot.id = "foot";
      foot.append(news, shelf);
      this.body.append(foot);
    }
    // The headline, the tally and the fold-all button live in the Dock's
    // band in the app (one band with the pane's and the side column's
    // headers); they are kept here, hidden, as the board's scripts write them.
    // Once a frame at most, and only when it changed: the cat's classes move often.
    let said = "", queued = 0;
    // Observe only `<header>` (which owns `#need`, `#tally`, `#foldall`), not
    // the full board tree, so row/cat/news mutations never trigger rAF checks.
    const summaryTarget = this.body.querySelector("header") ?? this.root;
    new MutationObserver(() => {
      if (queued) return;
      queued = requestAnimationFrame(() => {
        queued = 0;
        const s = this.summary();
        const key = JSON.stringify(s);
        if (key === said) return;
        said = key;
        this.onSummary(s);
      });
    }).observe(summaryTarget, {
      subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["class", "hidden", "data-mode"],
    });
    // The app's light or dark (and Daylight), as the board's :host([data-theme])
    // and :host([data-daylight]) read it.
    // The density too (density.ts), as :host([data-density]) reads it.
    const theme = () => {
      const { theme: t, daylight, density, appState } = document.documentElement.dataset;
      if (t) this.el.dataset.theme = t;
      else delete this.el.dataset.theme;
      if (daylight !== undefined) this.el.dataset.daylight = "";
      else delete this.el.dataset.daylight;
      if (density) this.el.dataset.density = density;
      else delete this.el.dataset.density;
      if (appState) this.el.dataset.appState = appState;
      else delete this.el.dataset.appState;
    };
    theme();
    new MutationObserver(theme).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-daylight", "data-density", "data-app-state"] });
  }

  private rows(): Record<string, unknown>[] {
    const rows = (this.last as { rows?: unknown } | null)?.rows;
    return Array.isArray(rows) ? rows : [];
  }

  /** The ⋯ menu's Pin to top and the rest, or a drag in Next up. */
  private pin(d: Record<string, unknown>): void {
    this.pins = act(this.pins, this.rows(), String(d.ws ?? ""), String(d.act ?? ""), typeof d.at === "number" ? d.at : 0);
    try {
      localStorage.setItem(PINS_KEY, JSON.stringify(this.pins));
    } catch {
      /* storage full or off: they hold until the app restarts */
    }
    this.draw(this.last);
  }

  /** Draw the board the hub built, and wire its clicks (each push, as a page's). */
  private draw(d: unknown): void {
    this.last = d;
    // A pin is being dragged: the drop draws the newest board (pin).
    if (this.root.getElementById("rows")?.hasAttribute("data-pin-drag")) return;
    g.__boardRender(d, { root: this.root, host: this.el, app: true, pins: onBoard(this.pins, this.rows()).map((p) => p.id) });
    g.__boardIntent({
      port: 0, token: "", parents: [], root: this.root, mount: this.body,
      app: {
        tell: (msg) => {
          const m = msg as Record<string, unknown>;
          if (m.crew === "pin") this.pin(m);
          else this.onMessage(m);
        },
        act: (a, r, x) => invoke<Act>("board_act", { action: a, row: r, extra: x }).catch((e) => ({ ok: false, detail: String(e) })),
        listen: (fn) => { this.hear = fn; },
      },
    });
  }

  /** Draw the last board again. */
  redraw(): void {
    if (this.last) this.draw(this.last);
  }

  /** The headline as the board last wrote it. */
  summary(): BoardSummary {
    const need = this.root.getElementById("need");
    const fold = this.root.getElementById("foldall");
    return {
      need: need?.textContent ?? "",
      on: !!need?.classList.contains("on"),
      tally: [...this.root.querySelectorAll<HTMLElement>("#tally .tl")].map((t) => ({
        kind: [...t.classList].find((c) => c !== "tl") ?? "",
        text: t.textContent ?? "",
        title: t.title,
      })),
      fold: !fold || fold.hidden ? null : fold.dataset.mode === "expand" ? "expand" : "collapse",
    };
  }

  /** Where the cat's shelf is in the window, for the Tray to open above it. */
  shelfRect(): DOMRect | null {
    return this.root.getElementById("shelf")?.getBoundingClientRect() ?? null;
  }

  /** The band's fold-all: the board's own button, so its scripts keep the choice. */
  foldAll(): void {
    this.root.getElementById("foldall")?.click();
  }

  /** Say something to the board, as the app's postMessage to its frame did. */
  tell(msg: Record<string, unknown>): void {
    this.hear?.(msg);
  }

  async start(): Promise<void> {
    try {
      this.pins = parse(localStorage.getItem(PINS_KEY));
    } catch {
      /* no storage: no pins */
    }
    await listen<unknown>("hub:board", (e) => this.draw(e.payload));
    const d = await invoke<unknown>("board_state").catch(() => null);
    if (d) this.draw(d);
  }
}
