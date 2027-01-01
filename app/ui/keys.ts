// The keys sheet: every shortcut the app has, in one place. ? opens it while
// focus is in the app's own chrome (the top bar, the Dock band, the pane's
// and the side column's header rows, the board); a ? typed in a terminal, a
// text field or the Wake goes there instead. ⌘/ opens it from anywhere,
// framed pages included: shell.rs registers it with the window's other
// shortcuts (sheet_keys), as the "keys" sheet:key.
//
// ui-checks/keys.check.mjs fails the build when sheet_keys names a shortcut
// that SHEET below does not list, or lists under other keys.
import { listen } from "@tauri-apps/api/event";

type Row = { keys: string; what: string; sheet?: string };

/** shell.rs's sheet_keys: each row's `sheet` is the name it is emitted as. */
export const SHEET: Row[] = [
  { keys: "⌘E", what: "The Wake in the Dock's side column, and back", sheet: "wake" },
  { keys: "⌘⇧E", what: "The side column full screen, then hidden, then back", sheet: "hide" },
  { keys: "⌘[", what: "Back, in the side column or Lookout", sheet: "back" },
  { keys: "⌘]", what: "Forward", sheet: "forward" },
  { keys: "⌃Tab", what: "The side column's next tab", sheet: "next" },
  { keys: "⌃⇧Tab", what: "Its previous tab", sheet: "prev" },
  { keys: "⌘⇧P", what: "The workspace's plan tabs, one after another", sheet: "group:plan" },
  { keys: "⌘⇧L", what: "Its review tabs", sheet: "group:review" },
  { keys: "⌘⇧A", what: "Its ask tabs", sheet: "group:ask" },
  { keys: "⌘⇧O", what: "Its other tabs", sheet: "group:other" },
  { keys: "⌘.", what: "The next workspace that needs you", sheet: "attention" },
  { keys: "⌘K", what: "Search sessions, GitHub and connected services", sheet: "search" },
  { keys: "⌘B", what: "The Bosun, dropped down over any view", sheet: "bosun" },
  { keys: "⌘/", what: "This sheet", sheet: "keys" },
];

const GROUPS: { name: string; rows: Row[] }[] = [
  { name: "Anywhere in the window", rows: SHEET },
  {
    name: "In the app's own bars",
    rows: [
      { keys: "⌘1 … ⌘9", what: "The views: Dock, Voyages, Lookout, Radar, Bosun, then More's" },
      { keys: "Esc", what: "Hide the window (or put the Bosun away)" },
      { keys: "?", what: "This sheet" },
      { keys: "Tab", what: "Across the top bar, then the Dock's band" },
    ],
  },
  {
    name: "In a chat",
    rows: [
      { keys: "⌘F", what: "Find in the chat, folded steps included" },
      { keys: "Enter or ⌘G", what: "The next match (⇧ for the previous one)" },
      { keys: "⌥C ⌥W ⌥R ⌥Z", what: "In the find bar: match case, whole word, regex, fuzzy" },
      { keys: "Esc", what: "Close the find bar" },
      { keys: "⌥↑ ⌥↓", what: "The previous or next prompt (from the feed, or an empty composer)" },
      { keys: "⌥⌘O", what: "The outline of the chat's prompts" },
    ],
  },
  {
    name: "On the board",
    rows: [
      { keys: "Enter or Space", what: "On a card's ⋯ or one of its items: open it, or do it" },
      { keys: "Esc", what: "Shut the ⋯ menu" },
      { keys: "⇧F10 or ☰", what: "On a focused card: its ⋯ menu, as a right click opens it" },
      { keys: "Swipe ←  →", what: "A card's ⋯ menu, or its workspace (a finger or two)" },
    ],
  },
  {
    name: "From any app",
    rows: [
      { keys: "⌥Space", what: "Show or hide the window (⌃⌥Space when another app holds it)" },
      { keys: "⌥⇧Space", what: "Search sessions" },
    ],
  },
];

/** Whether a ? pressed with focus on `at` is for this sheet: it is in the
 *  app's chrome, and not in a field that takes typing. */
export function inChrome(at: Element | null): boolean {
  if (!at || at === document.body) return false;
  if (at.closest("input, textarea, select, [contenteditable]:not([contenteditable=false])")) return false;
  return !!at.closest("body > header, .dock-band, .sheet-chat-sessions, .sheet-strip, .dock-board-host");
}

export class KeysSheet {
  readonly el: HTMLDivElement;
  private back: Element | null = null;

  constructor() {
    const el = document.createElement("div");
    el.className = "keys";
    el.hidden = true;
    el.setAttribute("role", "dialog");
    el.setAttribute("aria-modal", "true");
    el.setAttribute("aria-labelledby", "keys-title");
    const card = document.createElement("div");
    card.className = "keys-card";
    card.tabIndex = -1;
    const head = document.createElement("div");
    head.className = "keys-head";
    const h = document.createElement("h2");
    h.id = "keys-title";
    h.textContent = "Keys";
    const x = document.createElement("button");
    x.type = "button";
    x.className = "keys-x";
    x.textContent = "Close";
    x.setAttribute("aria-label", "Close the keys sheet (Esc)");
    x.addEventListener("click", () => this.close());
    head.append(h, x);
    card.append(head);
    for (const g of GROUPS) {
      const sec = document.createElement("section");
      const t = document.createElement("h3");
      t.textContent = g.name;
      const dl = document.createElement("dl");
      for (const r of g.rows) {
        const dt = document.createElement("dt");
        const kbd = document.createElement("kbd");
        kbd.textContent = r.keys;
        dt.append(kbd);
        const dd = document.createElement("dd");
        dd.textContent = r.what;
        dl.append(dt, dd);
      }
      sec.append(t, dl);
      card.append(sec);
    }
    el.append(card);
    // A click on the scrim, outside the card, puts it away.
    el.addEventListener("click", (e) => {
      if (e.target === el) this.close();
    });
    document.body.append(el);
    this.el = el;

    // While it is up the sheet is modal: Esc puts it away, not the window
    // (main.ts hides the window on an Escape nobody took), wherever focus
    // is, and Tab goes round the sheet's own stops.
    document.addEventListener(
      "keydown",
      (e) => {
        if (!this.isOpen()) return;
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopImmediatePropagation();
          this.close();
        } else if (e.key === "Tab") {
          e.preventDefault();
          const stops: HTMLElement[] = [card, x];
          const i = stops.indexOf(document.activeElement as HTMLElement);
          stops[(i + (e.shiftKey ? stops.length - 1 : 1)) % stops.length].focus();
        }
      },
      true,
    );

    document.addEventListener("keydown", (e) => {
      if (e.key !== "?" || e.metaKey || e.ctrlKey || e.altKey || e.defaultPrevented) return;
      if (!this.el.hidden || !inChrome(document.activeElement)) return;
      e.preventDefault();
      this.open();
    });
    void listen<string>("sheet:key", (e) => {
      if (e.payload === "keys") this.toggle();
    }).catch(() => {});
  }

  isOpen(): boolean {
    return !this.el.hidden;
  }

  open(): void {
    if (this.isOpen()) return;
    this.back = document.activeElement;
    this.el.hidden = false;
    (this.el.querySelector(".keys-card") as HTMLElement).focus();
  }

  close(): void {
    if (!this.isOpen()) return;
    this.el.hidden = true;
    const b = this.back as HTMLElement | null;
    this.back = null;
    if (b?.isConnected && typeof b.focus === "function") b.focus();
  }

  toggle(): void {
    if (this.isOpen()) this.close();
    else this.open();
  }
}
