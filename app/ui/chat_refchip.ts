// A ref in a chat reply drawn as a chip (chat_refs.ts finds them): a small
// pill with its kind's glyph and the ref, opening in the browser. A GitHub
// chip, once on screen, learns where a bare #412 goes from its chat's repo
// and tints by the pull request's or issue's state (gh_card); hovering shows
// the GitHub card. Local paths to directories, images, and videos, and any
// file named with @ (chat_paths.ts),
// settle on disk the same way: directories offer Finder / GitHub options, and
// images and videos open in the Sheet preview, and a file opens as a link to it does. Everything reaches the app
// through the chat transport.
import { follow, invoke, openMedia, transport } from "./chat_transport";
import { cardFor, HoverCard, type Card } from "./gh_card";
import { codePathCandidate, pathSplit } from "./chat_paths";
import { ghHref, ghLabel, linkRef, refSplit, urlRef, type Ref, type RefCtx } from "./chat_refs";

const SVG = "http://www.w3.org/2000/svg";

/** Each kind's glyph, in a 12×12 box: a pull request's branches, an issue's
 *  ring, a plain ring before gh_card says which, a Shortcut story's flag, a
 *  Jira diamond, and folder/image/video marks for local path chips. */
const GLYPH: Record<string, string> = {
  pr: "M3 4v4.3M4.2 2.8a1.2 1.2 0 1 1-2.4 0 1.2 1.2 0 0 1 2.4 0zM4.2 9.5a1.2 1.2 0 1 1-2.4 0 1.2 1.2 0 0 1 2.4 0zM10.2 9.5a1.2 1.2 0 1 1-2.4 0 1.2 1.2 0 0 1 2.4 0zM9 8.3V5a2 2 0 0 0-2-2H5.6M6.8 1.8 5.6 3l1.2 1.2",
  issue: "M6 1.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9zM6 4v2.4M6 8.2v.1",
  gh: "M6 2.5a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7z",
  sc: "M3 10.5V1.8M3 2h6l-1.4 2.2L9 6.4H3",
  jira: "M6 1.5 10.5 6 6 10.5 1.5 6zM6 4.2 7.8 6 6 7.8 4.2 6z",
  dir: "M1.5 3h3l1 1.2h5v5.3h-9z",
  file: "M3 1.5h4l2 2v7H3zM7 1.5v2h2",
  image: "M1.5 2.5h9v7h-9zM1.5 8l3-3 2.5 2.5L8.5 6l2 2M8 4.2h.01",
  video: "M1.5 2.5h9v7h-9zM4.8 4.3l3.2 1.7-3.2 1.7z",
};

function glyph(kind: string): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("chat-ico");
  const p = document.createElementNS(SVG, "path");
  p.setAttribute("d", GLYPH[kind]);
  svg.append(p);
  return svg;
}

// ---- where refs go ----

/** The Jira site and Shortcut workspace, app-wide, once the app said. */
let sites = { jira: "", shortcut: "" };
let asked: Promise<void> | null = null;

/** What the app's chat_ticket_refs says of `cwd`: its GitHub repo, and the sites. */
type Where = { repo: string; jira: string; shortcut: string };

function where(cwd: string): Promise<Where> {
  return invoke<Where>("chat_ticket_refs", { cwd }).catch(() => ({ repo: "", jira: "", shortcut: "" }));
}

/** Ask the app for the sites, once (a shared chat's guest may be refused:
 *  then only GitHub refs with their repo written out are chips). */
export function loadRefSites(): Promise<void> {
  asked ??= where("").then((w) => {
    sites = { jira: w.jira, shortcut: w.shortcut };
  });
  return asked;
}

/** How chat.ts finds refs: the sites known now, and the chat's repo later. */
export function refCtx(): RefCtx {
  return { repo: null, ...sites };
}

/** Each chat view's repo and cwd, by its element: set when it shows a chat. */
const repos = new WeakMap<Element, Promise<string>>();
const cwds = new WeakMap<Element, string>();

/** `view` shows a chat in `cwd`: its bare #412s go to that folder's repo,
 *  and its relative paths resolve against `cwd`. */
export function setRefRepo(view: Element, cwd: string): void {
  cwds.set(view, cwd);
  repos.set(view, cwd ? where(cwd).then((w) => w.repo) : Promise.resolve(""));
}

// ---- the chips ----

/** What gh_card last said of a ref, by its URL: a chip redrawn while a
 *  reply streams takes it at once, then settle asks again (gh_card's own
 *  minute-long cache answers most). */
const known = new Map<string, Card>();

function tint(a: HTMLAnchorElement, c: Card): void {
  for (const k of [...a.classList]) if (/^(st|k)-/.test(k)) a.classList.remove(k);
  a.classList.add(`st-${c.state}`, `k-${c.kind}`);
  a.firstChild?.replaceWith(glyph(c.kind));
  a.dataset.title = c.title;
  a.setAttribute("aria-label", `${c.kind === "pr" ? "Pull request" : "Issue"} ${a.textContent}, ${c.state}: ${c.title}`);
}

/** Once a GitHub chip is on screen: its repo, its URL, its state. */
const seen = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver((hits) => {
  for (const h of hits) {
    if (!h.isIntersecting) continue;
    seen!.unobserve(h.target);
    void settle(h.target as HTMLAnchorElement);
  }
});

async function settle(a: HTMLAnchorElement): Promise<void> {
  const view = a.closest(".chat-view");
  const own = (view && (await repos.get(view))) || "";
  const repo = a.dataset.repo || own;
  const n = a.dataset.n!;
  if (!repo) {
    // A bare #412 in a chat with no GitHub repo: plain text after all.
    a.replaceWith(a.textContent ?? "");
    return;
  }
  if (!a.dataset.href) a.dataset.href = a.href = ghHref(repo, n);
  a.lastChild!.textContent = ghLabel(repo, n, own);
  const c = await cardFor(a.dataset.href, invoke);
  if (!c) return;
  known.set(a.dataset.href, c);
  tint(a, c);
}

/** A ref as a chip. */
export function refChip(r: Ref): HTMLAnchorElement {
  const a = document.createElement("a");
  a.className = `chat-ref r-${r.kind}`;
  a.append(glyph(r.kind), Object.assign(document.createElement("span"), { textContent: r.label }));
  if (r.href) a.href = a.dataset.href = r.href;
  a.addEventListener("click", (ev) => {
    ev.preventDefault();
    if (a.dataset.href) void follow(a.dataset.href, ev);
  });
  if (r.kind === "gh") {
    a.dataset.repo = r.repo;
    a.dataset.n = r.n;
    const c = r.href ? known.get(r.href) : undefined;
    if (c) tint(a, c);
    // Watched from the next frame, and only if still on the page: the tail
    // of a streaming reply is redrawn every frame, and the observer keeps
    // whatever it watches until it is seen.
    requestAnimationFrame(() => a.isConnected && seen?.observe(a));
  }
  return a;
}

// ---- local paths (directories, images, videos) ----

type PathInfo = { kind: "dir" | "image" | "video" | "file"; abs: string; github?: string; line?: number };

const PATH_TTL_MS = 15_000;
const pathCache = new Map<string, { info: PathInfo | null; at: number }>();

/** Popover menu for directory chips: Open in Finder or Open on GitHub. */
class DirMenu {
  el: HTMLDivElement;
  private pathEl: HTMLElement;
  private finderBtn: HTMLButtonElement;
  private ghBtn: HTMLButtonElement;
  private anchor: HTMLButtonElement | null = null;
  private info: PathInfo | null = null;
  private onDocDown: (e: MouseEvent) => void;
  private onDocKey: (e: KeyboardEvent) => void;

  constructor(private host: HTMLElement) {
    this.el = document.createElement("div");
    this.el.className = "chat-dir-menu";
    this.el.setAttribute("role", "menu");
    this.el.hidden = true;

    this.pathEl = document.createElement("div");
    this.pathEl.className = "cdm-path";

    const row = document.createElement("div");
    row.className = "cdm-row";

    this.finderBtn = document.createElement("button");
    this.finderBtn.type = "button";
    this.finderBtn.className = "cdm-btn";
    this.finderBtn.setAttribute("role", "menuitem");
    this.finderBtn.append(glyph("dir"), Object.assign(document.createElement("span"), { textContent: "Open in Finder" }));
    this.finderBtn.addEventListener("click", () => {
      const abs = this.info?.abs;
      this.hide();
      if (abs) void invoke("open_in_finder", { path: abs }).catch(() => {});
    });

    this.ghBtn = document.createElement("button");
    this.ghBtn.type = "button";
    this.ghBtn.className = "cdm-btn";
    this.ghBtn.setAttribute("role", "menuitem");
    this.ghBtn.append(glyph("pr"), Object.assign(document.createElement("span"), { textContent: "Open on GitHub" }));
    this.ghBtn.addEventListener("click", (ev) => {
      const url = this.info?.github;
      this.hide();
      if (url) void follow(url, ev);
    });

    row.append(this.finderBtn, this.ghBtn);
    this.el.append(this.pathEl, row);
    this.el.addEventListener("mousedown", (e) => e.stopPropagation());
    host.append(this.el);

    this.onDocDown = (e: MouseEvent) => {
      const t = e.target as Node | null;
      if (t && (this.el.contains(t) || this.anchor?.contains(t))) return;
      this.hide();
    };
    this.onDocKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      const a = this.anchor;
      this.hide();
      a?.focus();
    };
  }

  toggle(anchor: HTMLButtonElement, info: PathInfo): void {
    if (!this.el.hidden && this.anchor === anchor) {
      this.hide();
      return;
    }
    if (this.anchor) this.anchor.setAttribute("aria-expanded", "false");
    this.anchor = anchor;
    this.info = info;
    anchor.setAttribute("aria-expanded", "true");
    this.pathEl.textContent = info.abs;
    this.pathEl.title = info.abs;
    this.ghBtn.disabled = !info.github;
    this.ghBtn.title = info.github ? info.github : "Not in a GitHub repository";
    this.el.hidden = false;

    const hr = this.host.getBoundingClientRect();
    const ar = anchor.getBoundingClientRect();
    const w = this.host.clientWidth;
    const mw = Math.min(380, w - 16);
    this.el.style.maxWidth = `${mw}px`;
    const ew = Math.min(this.el.offsetWidth, mw);
    const left = ar.left - hr.left;
    this.el.style.left = `${Math.max(8, Math.min(left, w - ew - 8))}px`;
    const h = this.el.offsetHeight;
    const below = ar.bottom - hr.top + 6;
    const above = ar.top - hr.top - h - 6;
    this.el.style.top = `${below + h <= this.host.clientHeight - 4 || above < 4 ? below : above}px`;

    document.addEventListener("mousedown", this.onDocDown, true);
    document.addEventListener("keydown", this.onDocKey, true);
  }

  hide(): void {
    if (this.el.hidden) return;
    this.el.hidden = true;
    this.anchor?.setAttribute("aria-expanded", "false");
    this.anchor = null;
    this.info = null;
    document.removeEventListener("mousedown", this.onDocDown, true);
    document.removeEventListener("keydown", this.onDocKey, true);
  }
}

const dirMenus = new WeakMap<Element, DirMenu>();

/** An @ mention's words on its chip: the path, then its lines after a colon
 *  ("chat.ts:4-12"). Any other label is itself. */
function mentionLabel(label: string): string {
  return label.startsWith("@") ? label.slice(1).replace(/"/g, "").replace(/#L(\d+(?:-\d+)?)$/, ":$1") : label;
}

function pathChip(label: string, info: PathInfo): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = `chat-ref r-${info.kind}`;
  b.append(glyph(info.kind), Object.assign(document.createElement("span"), { textContent: mentionLabel(label) }));
  if (info.kind === "dir") {
    b.title = info.github ? `${info.abs} — Open in Finder or GitHub` : `${info.abs} — Open in Finder`;
    b.setAttribute("aria-label", `Directory ${label}: open options`);
    b.setAttribute("aria-haspopup", "menu");
    b.setAttribute("aria-expanded", "false");
  } else if (info.kind === "file") {
    b.title = `Open ${info.abs}${info.line ? ` at line ${info.line}` : ""}`;
    b.setAttribute("aria-label", `Open ${mentionLabel(label)}`);
  } else {
    b.title = `Preview ${info.abs}`;
    b.setAttribute("aria-label", `Preview ${info.kind} ${label}`);
  }
  b.addEventListener("click", (ev) => {
    ev.preventDefault();
    ev.stopPropagation();
    if (info.kind === "dir") {
      const view = b.closest(".chat-view");
      const menu = view ? dirMenus.get(view) : undefined;
      if (menu) menu.toggle(b, info);
      else void invoke("open_in_finder", { path: info.abs }).catch(() => {});
    } else if (info.kind === "file") {
      const url = `file://${info.abs.split("/").map(encodeURIComponent).join("/")}`;
      void (info.line ? invoke("open_in_editor", { path: info.abs, line: info.line, col: null }) : follow(url, ev)).catch(() => {});
    } else {
      void openMedia(info.abs, info.kind, ev).catch(() => {});
    }
  });
  return b;
}

function applyPath(el: HTMLElement, info: PathInfo | null): void {
  if (!el.isConnected) return;
  const label = el.dataset.pathLabel ?? el.textContent ?? "";
  if (info) {
    el.replaceWith(pathChip(label, info));
  } else if (el.classList.contains("chat-path-cand")) {
    el.replaceWith(label);
  } else {
    delete el.dataset.pathCand;
    delete el.dataset.pathLabel;
  }
}

const pathSeen = typeof IntersectionObserver === "undefined" ? null : new IntersectionObserver((hits) => {
  const byCwd = new Map<string, HTMLElement[]>();
  for (const h of hits) {
    if (!h.isIntersecting) continue;
    pathSeen!.unobserve(h.target);
    const el = h.target as HTMLElement;
    const raw = el.dataset.pathCand;
    if (!raw) continue;
    const view = el.closest(".chat-view");
    const cwd = (view && cwds.get(view)) || "";
    const list = byCwd.get(cwd) ?? [];
    list.push(el);
    byCwd.set(cwd, list);
  }
  for (const [cwd, els] of byCwd) void resolvePathBatch(cwd, els);
});

async function resolvePathBatch(cwd: string, els: HTMLElement[]): Promise<void> {
  const now = performance.now();
  const key = (raw: string) => `${cwd}\u0000${raw}`;
  const ask: string[] = [];
  const askSet = new Set<string>();
  for (const el of els) {
    const raw = el.dataset.pathCand;
    if (!raw) continue;
    const cached = pathCache.get(key(raw));
    if (cached && now - cached.at < PATH_TTL_MS) {
      applyPath(el, cached.info);
    } else if (!askSet.has(raw)) {
      askSet.add(raw);
      ask.push(raw);
    }
  }
  if (!ask.length) return;
  const CHUNK = 200;
  for (let i = 0; i < ask.length; i += CHUNK) {
    const slice = ask.slice(i, i + CHUNK);
    const res = await invoke<(PathInfo | null)[]>("chat_resolve_paths", { cwd, paths: slice }).catch(() => slice.map(() => null));
    const at = performance.now();
    slice.forEach((raw, j) => pathCache.set(key(raw), { info: res[j] ?? null, at }));
  }
  for (const el of els) {
    const raw = el.dataset.pathCand;
    if (!raw || !askSet.has(raw)) continue;
    applyPath(el, pathCache.get(key(raw))?.info ?? null);
  }
}

/** Watch an inline `<code>` element: if its text is a real directory, image,
 *  or video on disk, upgrade it to a clickable chip; otherwise leave it code. */
export function watchCodePath(code: HTMLElement, raw: string): void {
  if (transport().kind === "guest") return;
  const cand = codePathCandidate(raw);
  if (!cand) return;
  code.dataset.pathCand = cand;
  code.dataset.pathLabel = raw;
  requestAnimationFrame(() => code.isConnected && pathSeen?.observe(code));
}

function appendPaths(into: HTMLElement, text: string): void {
  if (transport().kind === "guest") {
    into.append(text);
    return;
  }
  for (const p of pathSplit(text)) {
    if (typeof p === "string") {
      into.append(p);
    } else {
      const span = document.createElement("span");
      span.className = "chat-path-cand";
      span.textContent = p.label;
      span.dataset.pathCand = p.raw;
      span.dataset.pathLabel = p.label;
      into.append(span);
      requestAnimationFrame(() => span.isConnected && pathSeen?.observe(span));
    }
  }
}

/** `text` with its refs and path candidates as chips, appended to `into`. */
export function refsInto(into: HTMLElement, text: string): void {
  for (const p of refSplit(text, refCtx())) {
    if (typeof p === "string") appendPaths(into, p);
    else into.append(refChip(p));
  }
}

/** A bare link, or a markdown link, as a chip when it is one. */
export function linkChip(text: string, href: string): HTMLAnchorElement | null {
  const r = text === href ? urlRef(href, refCtx()) : linkRef(text, href, refCtx());
  return r ? refChip(r) : null;
}

/** Show the GitHub card over `view` when the pointer rests on a GitHub chip,
 *  and attach the directory options menu (Finder / GitHub) for path chips. */
export function refCards(view: HTMLElement): void {
  const card = new HoverCard(view, invoke);
  const dirMenu = new DirMenu(view);
  dirMenus.set(view, dirMenu);
  view.addEventListener("mouseover", (e) => {
    const a = (e.target as Element).closest?.<HTMLAnchorElement>(".chat-ref.r-gh");
    if (a?.dataset.href) card.hover(a.dataset.href, e);
  });
  view.addEventListener("mouseout", (e) => {
    const a = (e.target as Element).closest?.(".chat-ref.r-gh");
    if (a && !a.contains(e.relatedTarget as Node)) card.hide();
  });
  view.addEventListener("scroll", () => {
    card.hide();
    dirMenu.hide();
  }, true);
}
