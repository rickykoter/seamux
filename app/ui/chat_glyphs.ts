// The status row's small gauges: a ring for how full the context is, a pie
// for the five-hour usage, and stacked cards for work in the background.
// Each is a 14px SVG beside a short number; the whole reading is in the
// part's title, so hovering a glyph says what it means.

const SVG = "http://www.w3.org/2000/svg";

function svg(w: number, h: number): SVGSVGElement {
  const s = document.createElementNS(SVG, "svg");
  s.setAttribute("viewBox", `0 0 ${w} ${h}`);
  s.setAttribute("width", String(w));
  s.setAttribute("height", String(h));
  s.setAttribute("aria-hidden", "true");
  s.classList.add("chat-glyph-i");
  return s;
}

function node<K extends keyof SVGElementTagNameMap>(tag: K, attrs: Record<string, string | number>, cls?: string): SVGElementTagNameMap[K] {
  const n = document.createElementNS(SVG, tag);
  for (const [k, v] of Object.entries(attrs)) n.setAttribute(k, String(v));
  if (cls) n.classList.add(cls);
  return n;
}

/** A glyph and its number in one span; `title` is the hover reading and the
 *  screen reader's words. */
function part(cls: string, icon: SVGSVGElement, label: string, title: string, warn = false): HTMLSpanElement {
  const s = document.createElement("span");
  s.className = `chat-glyph ${cls}${warn ? " warn" : ""}`;
  s.title = title;
  s.setAttribute("aria-label", title);
  const t = document.createElement("span");
  t.className = "chat-glyph-n";
  t.textContent = label;
  t.setAttribute("aria-hidden", "true");
  s.append(icon, t);
  return s;
}

/** A ring filled clockwise from the top by `frac` (0..1). */
export function ringPart(frac: number, label: string, title: string, warn: boolean): HTMLSpanElement {
  const s = svg(14, 14);
  const r = 5.25;
  const len = 2 * Math.PI * r;
  const f = Math.min(1, Math.max(0, frac));
  s.append(
    node("circle", { cx: 7, cy: 7, r }, "chat-glyph-track"),
    node("circle", { cx: 7, cy: 7, r, "stroke-dasharray": `${(f * len).toFixed(2)} ${len.toFixed(2)}`, transform: "rotate(-90 7 7)" }, "chat-glyph-ring"),
  );
  return part("ctx", s, label, title, warn);
}

/** A pie filled clockwise from the top by `frac` (0..1). */
export function piePart(frac: number, label: string, title: string, warn: boolean): HTMLSpanElement {
  const s = svg(14, 14);
  const f = Math.min(1, Math.max(0, frac));
  s.append(node("circle", { cx: 7, cy: 7, r: 6 }, "chat-glyph-disc"));
  if (f >= 0.999) s.append(node("circle", { cx: 7, cy: 7, r: 6 }, "chat-glyph-slice"));
  else if (f > 0) {
    const a = f * 2 * Math.PI;
    const x = 7 + 6 * Math.sin(a);
    const y = 7 - 6 * Math.cos(a);
    s.append(node("path", { d: `M7 7V1A6 6 0 ${f > 0.5 ? 1 : 0} 1 ${x.toFixed(2)} ${y.toFixed(2)}Z` }, "chat-glyph-slice"));
  }
  return part("five", s, label, title, warn);
}

/** Two stacked cards: subagents or tasks still running in the background. */
export function stackPart(n: number): HTMLSpanElement {
  const s = svg(16, 14);
  s.append(
    node("rect", { x: 1, y: 5, width: 9, height: 7, rx: 1.5 }, "chat-glyph-card"),
    node("rect", { x: 4.5, y: 2, width: 9, height: 7, rx: 1.5 }, "chat-glyph-card"),
  );
  return part("bg", s, String(n), `${n} subagent${n === 1 ? "" : "s"} or task${n === 1 ? "" : "s"} running in the background`);
}
