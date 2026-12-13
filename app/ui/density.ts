// How roomy the app's controls are: Compact, Comfortable (the app as it has
// always looked) or Touch (every control a hit area of at least 44px), or
// Auto, which follows the display. One button beside the appearance button
// cycles them.
//
// The app is mac-only and a touch panel's fingers reach WebKit as mouse
// input (the person's driver, mactouch, posts mouse and scroll events), so
// pointer: coarse and hover: none never match. The density goes on this
// page's root as data-density instead, and every touch rule keys on that
// (ADR in the touch-density plan). board.ts copies it to the board's shadow
// host, and each framed page is told by a message ({ regattaDensity }), as
// Daylight is told.
//
// Auto picks Touch while the window's current monitor is the touch panel:
// its name contains the panel setting (seamux.density.panel, "MP161" by
// default, the name mactouch finds the panel by), and Comfortable anywhere
// else. It reads the monitor again when the window moves, changes scale,
// gains focus or is summoned. A pick on the button sticks per machine until
// the button comes back round to Auto. ⌥-click makes the display the window
// is on now the panel.
import { listen } from "@tauri-apps/api/event";
import { currentMonitor, getCurrentWindow } from "@tauri-apps/api/window";

export type Density = "compact" | "comfortable" | "touch";
export type Choice = "auto" | Density;

const KEY = "seamux.density";
const PANEL_KEY = "seamux.density.panel";
export const DEFAULT_PANEL = "MP161";

/** What a click goes to: compact, comfortable, touch, auto, compact. */
export function next(c: Choice): Choice {
  return c === "auto" ? "compact" : c === "compact" ? "comfortable" : c === "comfortable" ? "touch" : "auto";
}

/** The density Auto gives on a monitor of this name. */
export function auto(monitor: string | null, panel: string): Density {
  const p = panel.trim().toLowerCase();
  return monitor && p && monitor.toLowerCase().includes(p) ? "touch" : "comfortable";
}

function read(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function saved(): Choice {
  const v = read(KEY);
  return v === "compact" || v === "comfortable" || v === "touch" ? v : "auto";
}

function save(c: Choice): void {
  try {
    if (c === "auto") localStorage.removeItem(KEY);
    else localStorage.setItem(KEY, c);
  } catch {
    // Storage refused: the choice lasts until the app restarts.
  }
}

function panel(): string {
  return read(PANEL_KEY)?.trim() || DEFAULT_PANEL;
}

function savePanel(name: string): void {
  try {
    if (!name || name === DEFAULT_PANEL) localStorage.removeItem(PANEL_KEY);
    else localStorage.setItem(PANEL_KEY, name);
  } catch {
    // As above.
  }
}

/** The name of the display the window is on, as last read; null until then,
 *  or where there is none to read (a browser). */
let monitor: string | null = null;
let choice: Choice = saved();
let now: Density = choice === "auto" ? "comfortable" : choice;
const watchers = new Set<() => void>();

/** The density in force. */
export function density(): Density {
  return now;
}

/** Tell a framed page the density (it sets data-density on its own root). */
function tell(f: HTMLIFrameElement): void {
  try {
    f.contentWindow?.postMessage({ regattaDensity: now }, "*");
  } catch {
    // A frame mid-teardown: it will be told again when it loads.
  }
}

/** Put the density in force on this page's root and every framed page. */
function apply(): void {
  const d = choice === "auto" ? auto(monitor, panel()) : choice;
  now = d;
  const root = document.documentElement;
  if (root.dataset.density !== d) root.dataset.density = d;
  document.querySelectorAll("iframe").forEach(tell);
  watchers.forEach((w) => w());
}

// A frame that loads (or reloads) later is told too; load doesn't bubble.
document.addEventListener(
  "load",
  (e) => {
    if (e.target instanceof HTMLIFrameElement) tell(e.target);
  },
  true,
);

/** Read the window's monitor again, and apply what Auto gives on it. */
let reading = 0;
function reread(): void {
  const mine = ++reading;
  void currentMonitor()
    .then((m) => {
      if (mine !== reading) return;
      monitor = m?.name ?? null;
      apply();
    })
    .catch(() => {});
}

// The window moves (often, during a drag: read once it rests), changes
// scale, gains focus, or is summoned. macOS can move a window between
// displays by itself (one unplugged) without a move, so focus and summon
// read it again too. Every cause waits for a quiet 150ms, so a drag reads
// once, and a focus seen both by Tauri and by the page reads once.
let soonTimer = 0;
const soon = () => {
  window.clearTimeout(soonTimer);
  soonTimer = window.setTimeout(reread, 150);
};
try {
  const w = getCurrentWindow();
  void w.onMoved(soon).catch(() => {});
  void w.onScaleChanged(soon).catch(() => {});
  void w.onFocusChanged(({ payload }) => payload && soon()).catch(() => {});
} catch {
  // No Tauri window (a page outside the app): the monitor is never known.
}
window.addEventListener("focus", soon);
void listen("app:summoned", soon).catch(() => {});

const WORDS: Record<Density, string> = { compact: "Compact", comfortable: "Comfortable", touch: "Touch" };

/** The button's tooltip: the choice, the density it gives, the display the
 *  window is on, and what a click does. */
export function said(c: Choice, d: Density, on: string | null, p: string): string {
  const n = next(c);
  const display = on ? `this display is "${on}"` : "the display's name is not known";
  const now = c === "auto" ? `auto, ${d} now (${display}; Touch on a display whose name has "${p}")` : `${d} (${display})`;
  const then = n === "auto" ? "to follow the display" : `for ${n}`;
  return `Density: ${now}. Click ${then}. ⌥-click to make this display the touch panel.`;
}

/** The short word shown beside the icon after a click. */
function word(c: Choice, d: Density): string {
  return c === "auto" ? `Auto · ${WORDS[d]}` : WORDS[d];
}

const SAY_MS = 1500;

const NS = "http://www.w3.org/2000/svg";
/** The button's mark: a display (auto), three close lines (compact), three
 *  lines spaced out (comfortable), a fingertip in a ring (touch). */
function icon(c: Choice): SVGSVGElement {
  const s = document.createElementNS(NS, "svg");
  s.setAttribute("viewBox", "0 0 16 16");
  s.setAttribute("aria-hidden", "true");
  const path = (d: string, fill = false) => {
    const p = document.createElementNS(NS, "path");
    p.setAttribute("d", d);
    p.setAttribute("fill", fill ? "currentColor" : "none");
    p.setAttribute("stroke", "currentColor");
    p.setAttribute("stroke-width", "1.4");
    p.setAttribute("stroke-linecap", "round");
    p.setAttribute("stroke-linejoin", "round");
    s.append(p);
  };
  if (c === "auto") {
    path("M3 3h10a1 1 0 0 1 1 1v6.5a1 1 0 0 1-1 1H3a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1z");
    path("M6 14h4M8 11.5V14");
  } else if (c === "compact") {
    path("M3 5.5h10M3 8h10M3 10.5h10");
  } else if (c === "comfortable") {
    path("M3 3.5h10M3 8h10M3 12.5h10");
  } else {
    path("M8 6.5a1.5 1.5 0 1 0 0 3a1.5 1.5 0 1 0 0-3z", true);
    path("M8 2.5a5.5 5.5 0 1 0 0 11a5.5 5.5 0 1 0 0-11z");
  }
  return s;
}

/** The top bar's button. The density is in force before it returns (Auto
 *  starts at Comfortable and moves once the monitor is read). After a click
 *  a word beside the icon says the new density for a moment. */
export function densityButton(): HTMLButtonElement {
  apply();
  const b = document.createElement("button");
  b.type = "button";
  b.id = "density";
  const tag = document.createElement("span");
  tag.className = "appearance-said";
  tag.setAttribute("aria-live", "polite");
  let timer = 0;
  let shown: Choice | null = null;
  const draw = () => {
    if (shown !== choice) {
      b.replaceChildren(icon(choice), tag);
      shown = choice;
    }
    b.title = said(choice, now, monitor, panel());
    b.setAttribute("aria-label", b.title);
    b.dataset.choice = choice;
  };
  const say = (text: string) => {
    tag.textContent = text;
    b.classList.add("saying");
    window.clearTimeout(timer);
    timer = window.setTimeout(() => {
      b.classList.remove("saying");
      tag.textContent = "";
    }, SAY_MS);
  };
  b.addEventListener("click", (e) => {
    if (e.altKey) {
      // This display is the panel now: Auto gives Touch here.
      if (monitor) savePanel(monitor);
      apply();
      draw();
      say(monitor ? "Touch panel set" : "No display name");
      return;
    }
    choice = next(choice);
    save(choice);
    apply();
    draw();
    say(word(choice, now));
  });
  watchers.add(draw);
  draw();
  reread();
  return b;
}
