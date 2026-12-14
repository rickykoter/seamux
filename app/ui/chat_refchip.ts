// A ref in a chat reply drawn as a chip (chat_refs.ts finds them): a small
// pill with its kind's glyph and the ref, opening in the browser. A GitHub
// chip, once on screen, learns where a bare #412 goes from its chat's repo
// and tints by the pull request's or issue's state (gh_card); hovering shows
// the GitHub card. Everything reaches the app through the chat transport.
import { follow, invoke } from "./chat_transport";
import { cardFor, HoverCard, type Card } from "./gh_card";
import { ghHref, ghLabel, linkRef, refSplit, urlRef, type Ref, type RefCtx } from "./chat_refs";

const SVG = "http://www.w3.org/2000/svg";

/** Each kind's glyph, in a 12×12 box: a pull request's branches, an issue's
 *  ring, a plain ring before gh_card says which, a Shortcut story's flag, a
 *  Jira diamond. */
const GLYPH: Record<string, string> = {
  pr: "M3 4v4.3M4.2 2.8a1.2 1.2 0 1 1-2.4 0 1.2 1.2 0 0 1 2.4 0zM4.2 9.5a1.2 1.2 0 1 1-2.4 0 1.2 1.2 0 0 1 2.4 0zM10.2 9.5a1.2 1.2 0 1 1-2.4 0 1.2 1.2 0 0 1 2.4 0zM9 8.3V5a2 2 0 0 0-2-2H5.6M6.8 1.8 5.6 3l1.2 1.2",
  issue: "M6 1.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9zM6 4v2.4M6 8.2v.1",
  gh: "M6 2.5a3.5 3.5 0 1 1 0 7 3.5 3.5 0 0 1 0-7z",
  sc: "M3 10.5V1.8M3 2h6l-1.4 2.2L9 6.4H3",
  jira: "M6 1.5 10.5 6 6 10.5 1.5 6zM6 4.2 7.8 6 6 7.8 4.2 6z",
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

/** Each chat view's repo, by its element: set when it shows a chat. */
const repos = new WeakMap<Element, Promise<string>>();

/** `view` shows a chat in `cwd`: its bare #412s go to that folder's repo. */
export function setRefRepo(view: Element, cwd: string): void {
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

/** `text` with its refs as chips, appended to `into`. */
export function refsInto(into: HTMLElement, text: string): void {
  for (const p of refSplit(text, refCtx())) into.append(typeof p === "string" ? p : refChip(p));
}

/** A bare link, or a markdown link, as a chip when it is one. */
export function linkChip(text: string, href: string): HTMLAnchorElement | null {
  const r = text === href ? urlRef(href, refCtx()) : linkRef(text, href, refCtx());
  return r ? refChip(r) : null;
}

/** Show the GitHub card over `view` when the pointer rests on a GitHub chip. */
export function refCards(view: HTMLElement): void {
  const card = new HoverCard(view, invoke);
  view.addEventListener("mouseover", (e) => {
    const a = (e.target as Element).closest?.<HTMLAnchorElement>(".chat-ref.r-gh");
    if (a?.dataset.href) card.hover(a.dataset.href, e);
  });
  view.addEventListener("mouseout", (e) => {
    const a = (e.target as Element).closest?.(".chat-ref.r-gh");
    if (a && !a.contains(e.relatedTarget as Node)) card.hide();
  });
  view.addEventListener("scroll", () => card.hide(), true);
}
