// The band above a chat's composer that mods draw into (crew-core
// chat::band): Claude Code's "You should know" notes, and any other
// plugin's AbovePrompt tree. The relay asks claude for the tree as a
// desktop surface would; this module draws it as elements (never as HTML)
// and sends a press or typing back through the chat_band command.
//
// The tree is Claude Code's render tree: Box and Text with Ink's layout and
// style props (cells for sizes, theme keys or raw colors), Button, Input,
// Link, Markdown and Code; strings as text. What this page does not draw
// (Svg, Client, Raster, Image, Select, the engine's own part) is left out.

/** One node of a render tree, as the relay hands it on. */
export type BandNode = string | number | { type?: unknown; props?: unknown; children?: unknown; press?: unknown; [k: string]: unknown };

/** Where a Button's or Input's handler lives: the plugin and its handle. */
export type Press = { plugin: string; handle: number };

/** A Button the band draws, as a hotkey finds it. */
export type BandButton = Press & { key: string; label: string; hotkey: string; dismiss: boolean };

/** What the band does with the person's acts. */
export type BandActs = {
  press(p: Press, key: string, href?: string): void;
  input(p: Press, key: string, kind: "change" | "submit", value: string): void;
  /** Open a link, as the chat opens one. */
  link(href: string, ev: MouseEvent): void;
  /** Claude's markdown as elements (chat.ts mdInto), into `box`. */
  md(box: HTMLElement, text: string): void;
};

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const str = (v: unknown): string => (typeof v === "string" ? v : "");
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** A node's handler, when it carries a well-formed one. */
export function pressOf(n: unknown): Press | null {
  const p = obj(obj(n).press);
  const plugin = str(p.plugin);
  const handle = p.handle;
  return plugin && typeof handle === "number" && Number.isInteger(handle) ? { plugin, handle } : null;
}

function kids(n: unknown): BandNode[] {
  const c = obj(n).children;
  if (Array.isArray(c)) return c as BandNode[];
  return typeof c === "string" || typeof c === "number" ? [c] : [];
}

/** The Buttons a tree draws, in order, skipping any inside a Box drawn
 *  as `display: none`. */
export function bandButtons(tree: unknown): BandButton[] {
  const out: BandButton[] = [];
  const walk = (n: unknown): void => {
    if (!n || typeof n !== "object") return;
    const o = obj(n);
    const props = obj(o.props);
    if (o.type === "Box" && props.display === "none") return;
    if (o.type === "Button") {
      const p = pressOf(n);
      if (p) {
        const label = str(props.label) || str(kids(n)[0]);
        out.push({ ...p, key: str(props.key) || label, label, hotkey: str(props.hotkey).toLowerCase(), dismiss: props.role === "dismiss" });
      }
      return;
    }
    for (const k of kids(n)) walk(k);
  };
  walk(tree);
  return out;
}

/** The Button a key presses: its hotkey (one digit or lowercase letter);
 *  the last of two on one hotkey wins, as on the terminal. */
export function hotkeyButton(tree: unknown, key: string): BandButton | null {
  const k = key.toLowerCase();
  if (!/^[0-9a-z]$/.test(k)) return null;
  const hits = bandButtons(tree).filter((b) => b.hotkey === k);
  return hits.length ? hits[hits.length - 1] : null;
}

/** The words a tree says, run together: the band's accessible summary. */
export function bandText(tree: unknown): string {
  const parts: string[] = [];
  const walk = (n: unknown): void => {
    if (typeof n === "string" || typeof n === "number") {
      parts.push(String(n));
      return;
    }
    const o = obj(n);
    if (o.type === "Box" && obj(o.props).display === "none") return;
    if (o.type === "Markdown") parts.push(str(obj(o.props).text));
    else if (o.type === "Button" || o.type === "Link") parts.push(str(obj(o.props).label));
    for (const k of kids(n)) walk(k);
  };
  walk(tree);
  return parts.join(" ").replace(/\s+/g, " ").trim();
}

/** Claude Code's theme keys and Ink's color names, as this page's colors. */
const THEME: Record<string, string> = {
  claude: "var(--ef-text-orange)",
  claudeShimmer: "var(--ef-text-orange)",
  permission: "var(--ef-text-blue)",
  suggestion: "var(--ef-text-blue)",
  remember: "var(--ef-text-blue)",
  ide: "var(--ef-text-blue)",
  planMode: "var(--ef-text-aqua)",
  autoAccept: "var(--ef-text-purple)",
  fastMode: "var(--ef-text-orange)",
  success: "var(--ef-text-good)",
  error: "var(--ef-text-bad)",
  warning: "var(--ef-text-warn)",
  text: "var(--ef-text)",
  inverseText: "var(--ef-bg)",
  inactive: "var(--ef-text-faint)",
  subtle: "var(--ef-text-faint)",
  secondaryText: "var(--ef-text-dim)",
  promptBorder: "var(--ef-line2)",
  black: "var(--ef-text)",
  white: "var(--ef-text)",
  gray: "var(--ef-text-faint)",
  grey: "var(--ef-text-faint)",
  red: "var(--ef-text-red)",
  green: "var(--ef-text-green)",
  yellow: "var(--ef-text-yellow)",
  blue: "var(--ef-text-blue)",
  magenta: "var(--ef-text-purple)",
  cyan: "var(--ef-text-aqua)",
};

/** Background tints for the colors a Box may sit on. */
const BG: Record<string, string> = {
  error: "var(--ef-bg-red)",
  red: "var(--ef-bg-red)",
  success: "var(--ef-bg-green)",
  green: "var(--ef-bg-green)",
  warning: "var(--ef-bg-yellow)",
  yellow: "var(--ef-bg-yellow)",
  permission: "var(--ef-bg-blue)",
  suggestion: "var(--ef-bg-blue)",
  blue: "var(--ef-bg-blue)",
  inactive: "var(--ef-bg1)",
  subtle: "var(--ef-bg1)",
};

/** A tree's color as a CSS color this page trusts, or null: a theme key or
 *  Ink name (`red`, `redBright`, `ansi:red`), or a literal #hex or rgb(). */
export function bandColor(c: unknown, bg = false): string | null {
  const s = str(c).trim();
  if (!s) return null;
  if (/^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(s)) return s;
  if (/^rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}\s*(?:,\s*(?:0|1|0?\.\d+)\s*)?\)$/.test(s)) return s;
  const name = s.replace(/^ansi(?:256)?:/, "").replace(/Bright$/, "");
  const table = bg ? BG : THEME;
  return Object.prototype.hasOwnProperty.call(table, name) ? table[name] : null;
}

/** Cells as CSS: across in ch, down in a fraction of a line (a terminal
 *  row of space is a lot in a page). */
const across = (n: unknown): string | null => (num(n) === null ? null : `${Math.max(0, Math.min(num(n)!, 40))}ch`);
const down = (n: unknown): string | null => (num(n) === null ? null : `${Math.max(0, Math.min(num(n)!, 20)) * 0.4}em`);
const size = (n: unknown, f: (x: unknown) => string | null): string | null => {
  if (typeof n === "string" && /^\d{1,3}(?:\.\d+)?%$/.test(n)) return n;
  return f(n);
};

function boxStyle(e: HTMLElement, p: Record<string, unknown>): void {
  const st = e.style;
  // Ink's Box lays out in a row unless told otherwise.
  const dir = str(p.flexDirection);
  st.flexDirection = ["row", "column", "row-reverse", "column-reverse"].includes(dir) ? dir : "row";
  const column = st.flexDirection.startsWith("column");
  const set = (k: string, v: string | null) => {
    if (v !== null) st.setProperty(k, v);
  };
  const pick = (v: unknown, ok: string[]) => (ok.includes(str(v)) ? str(v) : null);
  set("flex-wrap", pick(p.flexWrap, ["nowrap", "wrap", "wrap-reverse"]));
  set("align-items", pick(p.alignItems, ["flex-start", "center", "flex-end", "stretch"]));
  set("align-self", pick(p.alignSelf, ["flex-start", "center", "flex-end", "auto"]));
  set("justify-content", pick(p.justifyContent, ["flex-start", "center", "flex-end", "space-between", "space-around", "space-evenly"]));
  if (num(p.flexGrow) !== null) st.flexGrow = String(Math.max(0, num(p.flexGrow)!));
  if (num(p.flexShrink) !== null) st.flexShrink = String(Math.max(0, num(p.flexShrink)!));
  // A gap runs along the Box's direction; columnGap and rowGap say which.
  if (p.gap !== undefined) set("gap", column ? down(p.gap) : across(p.gap));
  set("column-gap", across(p.columnGap));
  set("row-gap", down(p.rowGap));
  set("width", size(p.width, across));
  set("min-width", size(p.minWidth, across));
  set("height", size(p.height, down));
  set("min-height", size(p.minHeight, down));
  const sides: [string, string, (x: unknown) => string | null][] = [
    ["Top", "top", down], ["Bottom", "bottom", down], ["Left", "left", across], ["Right", "right", across],
  ];
  for (const what of ["margin", "padding"]) {
    for (const [P, css, f] of sides) {
      const axis = P === "Top" || P === "Bottom" ? "Y" : "X";
      const v = p[`${what}${P}`] ?? p[`${what}${axis}`] ?? p[what];
      set(`${what}-${css}`, f(v));
    }
  }
  if (str(p.borderStyle)) {
    const c = bandColor(p.borderColor) ?? "var(--ef-line2)";
    st.border = `1px ${p.borderStyle === "double" ? "double" : p.borderStyle === "classic" || p.borderStyle === "dashed" ? "dashed" : "solid"} ${c}`;
    st.borderRadius = p.borderStyle === "round" ? "var(--r-ctl)" : "2px";
    if (p.borderDimColor) st.borderColor = "var(--ef-line)";
    // A terminal border takes a cell: a little room inside it here.
    if (p.padding === undefined && p.paddingX === undefined && p.paddingLeft === undefined) st.paddingInline = "1ch";
  }
  set("background", bandColor(p.backgroundColor, true));
  if (p.overflow === "hidden") st.overflow = "hidden";
}

function textStyle(e: HTMLElement, p: Record<string, unknown>): void {
  const c = bandColor(p.color);
  if (c) e.style.color = c;
  const bg = bandColor(p.backgroundColor, true);
  if (bg) e.style.background = bg;
  if (p.bold) e.style.fontWeight = "600";
  if (p.italic) e.style.fontStyle = "italic";
  const lines = [p.underline && "underline", p.strikethrough && "line-through"].filter(Boolean).join(" ");
  if (lines) e.style.textDecoration = lines;
  if (p.dimColor) e.classList.add("dim");
  if (p.inverse) e.classList.add("inverse");
  if (typeof p.wrap === "string" && p.wrap.startsWith("truncate")) e.classList.add("clip");
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

/** Draw `tree` as elements. */
export function drawBand(tree: unknown, acts: BandActs): HTMLElement {
  const root = el("div", "chat-band-tree");
  const draw = (n: unknown, inText: boolean): Node | null => {
    if (typeof n === "string" || typeof n === "number") return document.createTextNode(String(n));
    const o = obj(n);
    const p = obj(o.props);
    switch (o.type) {
      case "Box": {
        const e = el("div", "band-box");
        boxStyle(e, p);
        if (p.display === "none") e.hidden = true;
        for (const k of kids(n)) {
          const c = draw(k, false);
          if (c) e.append(c);
        }
        return e;
      }
      case "Text": {
        // Text nests in Text (spans in a line); a Text's own line wraps.
        const e = el("span", inText ? "band-span" : "band-text");
        textStyle(e, p);
        for (const k of kids(n)) {
          const c = draw(k, true);
          if (c) e.append(c);
        }
        return e;
      }
      case "Button": {
        const pr = pressOf(n);
        const label = str(p.label) || str(kids(n)[0]);
        if (!pr || !label) return null;
        const dismiss = p.role === "dismiss";
        const b = el("button", `band-btn${p.plain ? " plain" : ""}${p.variant === "primary" ? " primary" : ""}${dismiss ? " dismiss" : ""}${p.dimColor ? " dim" : ""}`);
        b.type = "button";
        const hk = str(p.hotkey).toLowerCase();
        if (dismiss) {
          // A desktop draws its close control at the band's edge.
          b.setAttribute("aria-label", label);
          b.title = hk ? `${label} (${hk})` : label;
          const NS = "http://www.w3.org/2000/svg";
          const svg = document.createElementNS(NS, "svg");
          svg.setAttribute("viewBox", "0 0 12 12");
          svg.setAttribute("width", "12");
          svg.setAttribute("height", "12");
          svg.setAttribute("aria-hidden", "true");
          const path = document.createElementNS(NS, "path");
          path.setAttribute("d", "M3 3l6 6M9 3 3 9");
          svg.append(path);
          b.append(svg);
        } else {
          if (hk) b.append(el("kbd", "band-key", hk));
          b.append(el("span", "band-btn-t", label));
          if (hk) b.title = `${label} (${hk})`;
        }
        b.dataset.hotkey = hk;
        b.dataset.key = str(p.key) || label;
        b.addEventListener("click", () => acts.press(pr, str(p.key) || label));
        return b;
      }
      case "Input": {
        const pr = pressOf(n);
        if (!pr) return null;
        const key = str(p.key);
        const wrap = el("label", "band-input");
        if (str(p.label)) wrap.append(el("span", "band-input-l", str(p.label)));
        const i = el("input");
        i.type = "text";
        i.dataset.key = key;
        i.placeholder = str(p.placeholder);
        i.value = str(p.value);
        let timer = 0;
        i.addEventListener("input", () => {
          clearTimeout(timer);
          timer = window.setTimeout(() => acts.input(pr, key, "change", i.value), 250);
        });
        i.addEventListener("keydown", (ev) => {
          if (ev.key === "Enter" && !ev.isComposing) {
            ev.preventDefault();
            clearTimeout(timer);
            acts.input(pr, key, "submit", i.value);
          }
          // Keys typed here are the field's, not the band's hotkeys.
          ev.stopPropagation();
        });
        if (p.autoFocus) queueMicrotask(() => i.focus());
        wrap.append(i);
        return wrap;
      }
      case "Link": {
        const href = str(p.href);
        if (!/^https?:\/\//i.test(href)) return document.createTextNode(str(p.label) || href);
        const a = el("a", "chat-link band-link");
        a.href = href;
        a.title = href;
        const inner = kids(n);
        if (inner.length) for (const k of inner) { const c = draw(k, true); if (c) a.append(c); }
        else a.textContent = str(p.label) || href;
        a.addEventListener("click", (ev) => {
          ev.preventDefault();
          acts.link(href, ev);
        });
        return a;
      }
      case "Markdown": {
        const box = el("div", `band-md${p.dimColor ? " dim" : ""}`);
        acts.md(box, str(p.text));
        // A Markdown its plugin answers the links of: a click there is a press.
        const pr = pressOf(n);
        const pressable = Array.isArray(p.pressableLinks) ? (p.pressableLinks as unknown[]).map(str) : [];
        if (pr && pressable.length) {
          box.addEventListener("click", (ev) => {
            const a = (ev.target as HTMLElement).closest("a");
            const href = a?.getAttribute("href") ?? "";
            if (a && pressable.includes(href)) {
              ev.preventDefault();
              ev.stopPropagation();
              acts.press(pr, str(p.key), href);
            }
          }, true);
        }
        return box;
      }
      case "Code": {
        const pre = el("pre", "band-code");
        pre.append(el("code", "", str(p.source)));
        return pre;
      }
      default:
        return null;
    }
  };
  const top = draw(tree, false);
  if (top) root.append(top);
  return root;
}
