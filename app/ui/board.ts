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

export class Board {
  readonly el = document.createElement("div");
  private root: ShadowRoot;
  private body: HTMLElement;
  private hear: ((d: unknown) => void) | null = null;
  /** What the board says to the app, as a frame's postMessage would. */
  onMessage: (d: Record<string, unknown>) => void = () => {};

  constructor() {
    this.el.className = "dock-board-host";
    this.root = this.el.attachShadow({ mode: "open" });
    const { css, body } = takeApart(page);
    const style = document.createElement("style");
    style.textContent = shadowCss(css) + "\n:host{display:block;overflow:auto;height:100%}";
    this.body = document.createElement("div");
    this.body.id = "board-body";
    this.body.innerHTML = body;
    this.root.append(style, this.body);
    // The app's light or dark (and Daylight), as the board's :host([data-theme])
    // and :host([data-daylight]) read it.
    const theme = () => {
      const { theme: t, daylight } = document.documentElement.dataset;
      if (t) this.el.dataset.theme = t;
      else delete this.el.dataset.theme;
      if (daylight !== undefined) this.el.dataset.daylight = "";
      else delete this.el.dataset.daylight;
    };
    theme();
    new MutationObserver(theme).observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-daylight"] });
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
