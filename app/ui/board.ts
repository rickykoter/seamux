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

type Render = (d: unknown, env: { root: ShadowRoot; host: HTMLElement; app: true }) => void;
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
#cat.nap.hop .zz,#cat.nap.perk .zz,#cat.nap.stretch .zz,#shelf[data-sky=night] .stars{animation:none}
@media (prefers-reduced-motion:no-preference){
#cat.nap.hop .body,#cat.pace.hop .body,#cat.swat.hop .body{animation:sp-hop 1.6s steps(1,end) 1}
#cat.nap.perk .body,#cat.pace.perk .body,#cat.swat.perk .body{animation:sp-perk 1.2s steps(1,end) 1}
#cat.nap.stretch .body,#cat.pace.stretch .body,#cat.swat.stretch .body{animation:sp-stretch 2.4s steps(1,end) 1}
}
.hud2:not(:has(#says:not(:empty),#stamp.stale)){display:none}
header{padding-bottom:0}
`;

export class Board {
  readonly el = document.createElement("div");
  private root: ShadowRoot;
  private body: HTMLElement;
  private hear: ((d: unknown) => void) | null = null;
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
    style.textContent = shadowCss(css) + "\n:host{display:block;overflow:auto;height:100%}" + IN_APP;
    this.body = document.createElement("div");
    this.body.id = "board-body";
    this.body.innerHTML = body;
    this.root.append(style, this.body);
    // The headline, the tally and the fold-all button live in the Dock's
    // band in the app (one band with the pane's and the side column's
    // headers); they are kept here, hidden, as the board's scripts write them.
    // Once a frame at most, and only when it changed: the cat's classes move often.
    let said = "", queued = 0;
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
    }).observe(this.root, {
      subtree: true, childList: true, characterData: true, attributes: true, attributeFilter: ["class", "hidden", "data-mode"],
    });
    // The app's light or dark (and Daylight), as the board's :host([data-theme])
    // and :host([data-daylight]) read it.
    // The density too (density.ts), as :host([data-density]) reads it.
    const theme = () => {
      const { theme: t, daylight, density } = document.documentElement.dataset;
      if (t) this.el.dataset.theme = t;
      else delete this.el.dataset.theme;
      if (daylight !== undefined) this.el.dataset.daylight = "";
      else delete this.el.dataset.daylight;
      if (density) this.el.dataset.density = density;
      else delete this.el.dataset.density;
    };
    theme();
    new MutationObserver(theme).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-daylight", "data-density"] });
  }

  /** Draw the board the hub built, and wire its clicks (each push, as a page's). */
  private draw(d: unknown): void {
    g.__boardRender(d, { root: this.root, host: this.el, app: true });
    g.__boardIntent({
      port: 0, token: "", parents: [], root: this.root, mount: this.body,
      app: {
        tell: (msg) => this.onMessage(msg as Record<string, unknown>),
        act: (a, r, x) => invoke<Act>("board_act", { action: a, row: r, extra: x }).catch((e) => ({ ok: false, detail: String(e) })),
        listen: (fn) => { this.hear = fn; },
      },
    });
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

  /** The band's fold-all: the board's own button, so its scripts keep the choice. */
  foldAll(): void {
    this.root.getElementById("foldall")?.click();
  }

  /** Say something to the board, as the app's postMessage to its frame did. */
  tell(msg: Record<string, unknown>): void {
    this.hear?.(msg);
  }

  async start(): Promise<void> {
    await listen<unknown>("hub:board", (e) => this.draw(e.payload));
    const d = await invoke<unknown>("board_state").catch(() => null);
    if (d) this.draw(d);
  }
}
