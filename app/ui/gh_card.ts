// The hover card for GitHub pull requests and issues, and the cards behind
// it (gh_card, kept a minute). A native pane's links show it (panelinks.ts)
// and so do a chat's refs (chat_refs.ts). It reaches the app only through the
// `call` it is given, so a chat module can use it over its transport.
import "./gh_card.css";

/** One app command and its answer (Tauri's invoke, or the chat transport's). */
export type Call = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

export type Card = {
  kind: "pr" | "issue";
  number: number;
  title: string;
  state: string;
  author: string;
  branch: string | null;
  checks: [number, number, number] | null;
  review: string | null;
  additions: number | null;
  deletions: number | null;
  excerpt: string;
  labels: string[];
};

const GH_RE = /^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/(pull|issues)\/\d+/;
/** Cards fetched, kept a minute: a pull request's checks move. */
const cards = new Map<string, { card: Promise<Card | null>; at: number }>();
const CARD_MS = 60_000;

/** The card for a pull request or issue link, asked of the app with `call`
 *  (gh_card) and kept a minute; null when it is neither, or gh failed. */
export function cardFor(url: string, call: Call): Promise<Card | null> {
  const key = url.match(GH_RE)?.[0] ?? url;
  const c = cards.get(key);
  if (c && performance.now() - c.at < CARD_MS) return c.card;
  const card = call<Card | null>("gh_card", { url: key }).catch(() => null);
  cards.set(key, { card, at: performance.now() });
  return card;
}

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

const REVIEW: Record<string, string> = { APPROVED: "approved", CHANGES_REQUESTED: "changes requested", REVIEW_REQUIRED: "review required" };

/** The hover card for GitHub pull requests and issues, over the pane. */
export class HoverCard {
  el = el("div", "pane-card");
  private timer = 0;
  private url = "";

  constructor(
    private host: HTMLElement,
    private call: Call,
  ) {
    this.el.hidden = true;
    this.el.setAttribute("role", "tooltip");
    host.append(this.el);
  }

  /** The pointer is on `url` at (x, y) in the page: a card in a moment, if
   *  it is a pull request or issue. */
  hover(url: string, e: MouseEvent): void {
    if (!GH_RE.test(url)) return;
    this.url = url;
    clearTimeout(this.timer);
    const r = this.host.getBoundingClientRect();
    const at = { x: e.clientX - r.left, y: e.clientY - r.top };
    this.timer = window.setTimeout(() => {
      void cardFor(url, this.call).then((c) => c && this.url === url && this.draw(c, at));
    }, 400);
  }

  hide(): void {
    clearTimeout(this.timer);
    this.url = "";
    this.el.hidden = true;
  }

  private draw(c: Card, at: { x: number; y: number }): void {
    const head = el("div", "pc-head");
    head.append(el("span", `pc-state ${c.state}`, c.state), el("span", "pc-num", `#${c.number}`));
    const parts: HTMLElement[] = [head, el("div", "pc-title", c.title)];
    const who = [c.author, c.branch].filter(Boolean).join(" · ");
    if (who) parts.push(el("div", "pc-who", who));
    const facts: string[] = [];
    if (c.checks) {
      const [ok, bad, wait] = c.checks;
      const total = ok + bad + wait;
      if (total) facts.push(bad ? `✗ ${bad} of ${total} checks failed` : wait ? `${wait} of ${total} checks running` : `✓ ${total} checks`);
    }
    if (c.review && REVIEW[c.review]) facts.push(REVIEW[c.review]);
    if (c.additions !== null && c.deletions !== null) facts.push(`+${c.additions} −${c.deletions}`);
    if (facts.length) {
      const f = el("div", "pc-facts", facts.join(" · "));
      if (c.checks?.[1]) f.classList.add("bad");
      parts.push(f);
    }
    if (c.excerpt) parts.push(el("div", "pc-body", c.excerpt));
    if (c.labels.length) {
      const l = el("div", "pc-labels");
      for (const n of c.labels.slice(0, 6)) l.append(el("span", "pc-label", n));
      parts.push(l);
    }
    this.el.replaceChildren(...parts);
    this.el.hidden = false;
    // Above the pointer where it fits, else below; inside the pane.
    const w = this.host.clientWidth;
    const cw = Math.min(360, w - 16);
    this.el.style.width = `${cw}px`;
    this.el.style.left = `${Math.max(8, Math.min(at.x - 24, w - cw - 8))}px`;
    const h = this.el.offsetHeight;
    this.el.style.top = `${at.y - h - 14 >= 4 ? at.y - h - 14 : at.y + 18}px`;
  }
}
