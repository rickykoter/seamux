// Small helpers for the phone's own pages: elements, icons and rows that keep
// their place (plan phone-access).

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

export function button(cls: string, text: string, press: () => void): HTMLButtonElement {
  const b = el("button", cls, text);
  b.type = "button";
  b.addEventListener("click", press);
  return b;
}

/** Set text only when it changed: a screen reader and a selection stay put. */
export function say(e: Element, text: string): void {
  if (e.textContent !== text) e.textContent = text;
}

/** Line icons on a 24 grid, in the text's colour. */
const PATHS = {
  back: "M15 5l-7 7 7 7",
  plus: "M12 5v14M5 12h14",
  close: "M6 6l12 12M18 6L6 18",
  tick: "M5 12l5 5 9-10",
  down: "M6 9l6 6 6-6",
  up: "M6 15l6-6 6 6",
  right: "M9 6l6 6-6 6",
  chat: "M5 5h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-8l-4 4v-4H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1z",
  terminal: "M5 7l5 5-5 5M12 18h7",
  pages: "M7 4h7l4 4v12H7zM14 4v4h4",
  fit: "M4 6v12M20 6v12M7 12h10M10 9l-3 3 3 3M14 9l3 3-3 3",
  past: "M5 12a7 7 0 1 0 2.200-5.100M5 4v4h4M12 8v4l3 2",
  search: "M17 11a6 6 0 1 1-12 0 6 6 0 0 1 12 0M16 16l4 4",
  dock: "M6 4h12a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2zM6 14h12a2 2 0 0 1 2 2v2a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2v-2a2 2 0 0 1 2-2z",
  bosun: "M19 12a7 7 0 1 1-14 0 7 7 0 0 1 14 0M14 12a2 2 0 1 1-4 0 2 2 0 0 1 4 0M12 3v7M12 14v7M3 12h7M14 12h7",
  lookout: "M4 7h10M4 12h7M4 17h10M20 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0M19.500 14.500L22 17",
  again: "M19 12a7 7 0 1 1-2.200-5.100M19 4v4h-4",
  dots: "M12 5h.01M12 12h.01M12 19h.01",
  more: "M5 12h.01M12 12h.01M19 12h.01",
} as const;
export type Icon = keyof typeof PATHS;

export function icon(name: Icon, size = 22): SVGSVGElement {
  const NS = "http://www.w3.org/2000/svg";
  const s = document.createElementNS(NS, "svg");
  for (const [k, v] of Object.entries({ viewBox: "0 0 24 24", width: size, height: size, fill: "none", stroke: "currentColor", "stroke-width": name === "more" || name === "dots" ? 3 : 1.8, "stroke-linecap": "round", "stroke-linejoin": "round", "aria-hidden": "true" })) s.setAttribute(k, String(v));
  const p = document.createElementNS(NS, "path");
  p.setAttribute("d", PATHS[name]);
  s.append(p);
  return s;
}

/** Put `want` in `box` in this order, moving only what is out of place, so
 *  what has the focus or a half-typed word is not taken out and put back. */
export function arrange(box: HTMLElement, want: HTMLElement[]): void {
  const keep = new Set<Element>(want);
  for (const c of [...box.children]) if (!keep.has(c)) c.remove();
  // The one in use stays, and the others move around it. One that comes from
  // another box has to move.
  const mine = want.findIndex((e) => e.parentElement === box && e.contains(document.activeElement));
  for (let i = mine < 0 ? want.length - 1 : mine - 1, next: Element | null = mine < 0 ? null : want[mine]; i >= 0; next = want[i--]) {
    if (want[i].nextElementSibling !== next || want[i].parentElement !== box) box.insertBefore(want[i], next);
  }
  if (mine >= 0) for (let i = mine + 1, last: Element = want[mine]; i < want.length; last = want[i++]) if (last.nextElementSibling !== want[i]) last.after(want[i]);
}

/** A sheet from the bottom of the screen, over the rest, with `head` in its
 *  title's place when given: it stays in view, and the sheet keeps its height
 *  while what is under it comes and goes. A dialog, so the
 *  page behind it is out of reach, and Escape and Android's back close it. */
export function sheet(title: string, fill: (into: HTMLElement, close: () => void) => void, head?: HTMLElement): void {
  const d = el("dialog", "sheet"), top = el("header", "top"), h = el("h2", "", title), body = el("div", "scroll");
  const x = button("ic", "", () => d.close());
  x.setAttribute("aria-label", "Close");
  x.append(icon("close"));
  d.setAttribute("aria-label", title);
  // The title takes the focus, not a box that would bring the keyboard up.
  h.tabIndex = -1;
  h.autofocus = !!head;
  top.append(h, ...(head ? [head] : []), x);
  d.append(top, body);
  fill(body, () => d.close());
  d.addEventListener("click", (e) => e.target === d && d.close());
  d.addEventListener("close", () => d.remove());
  document.getElementById("app")!.append(d);
  d.showModal();
  if (head) d.style.height = `min(86dvh, ${d.offsetHeight}px)`;
}
