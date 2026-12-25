// /btw in the chat: a side question for the Bosun, not Claude. Its card in
// the feed (the question, "asking the Bosun…", then the answer with its
// sources, or why there is none), and the ask itself. chat.ts routes /btw
// here and places the cards; chat_model.ts keeps the entries;
// seamux-app's chat_btw_app asks the Bosun and tells the relay.
import { invoke, stream, transport, follow } from "./chat_transport";
import { asideEnd, localAside, type Aside, type Chat } from "./chat_model";
import { sourceRow, sourceTarget, type Source } from "./bosun_model";

/** What the card and the ask reach in the chat view. */
export type AsideHost = {
  surface(): string;
  cwd(): string;
  chat(): Chat;
  /** Redraw an entry already in the feed. */
  redraw(key: string): void;
  /** An entry placed or changed outside a relay line: draw it at the next frame. */
  touch(key: string): void;
  /** Put text in the composer for Claude. */
  draft(text: string): void;
  note(m: string): void;
  /** Markdown into `box`, as the chat draws Claude's replies. */
  md<T extends HTMLElement>(box: T, text: string): T;
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** The Bosun's code root, for its relative file sources. */
let root: Promise<string> | null = null;

/** A source of a Bosun answer, as a button that opens it: a link, a file (one
 *  relative to the Bosun's code root too), or a copy of what opens nowhere
 *  (a ticket key, a query). Both of the chat's Bosun cards draw these. */
export function sourceChip(src: Source, note: (m: string) => void): HTMLButtonElement {
  const chip = el("button", "chat-aside-src", sourceRow(src).name);
  chip.type = "button";
  chip.title = [src.kind, src.ref].filter(Boolean).join(": ");
  chip.addEventListener("click", (e) => void openSource(src, e, note));
  return chip;
}

async function openSource(src: Source, e: MouseEvent, note: (m: string) => void): Promise<void> {
  let t = sourceTarget(src);
  if (!t && transport().kind === "app") {
    root ??= invoke<{ root?: string }>("bosun_status").then((v) => v?.root ?? "", () => "");
    t = sourceTarget(src, await root);
  }
  if (t && "url" in t) return void follow(t.url, e);
  if (t) return void follow(`file://${encodeURI(t.path)}`, e);
  try {
    await navigator.clipboard.writeText(src.ref);
    note(`Copied ${src.ref}`);
  } catch {
    note(src.ref);
  }
}

const SVG = "http://www.w3.org/2000/svg";
function glyph(d: string, cls = "chat-ico"): SVGSVGElement {
  const s = document.createElementNS(SVG, "svg");
  s.setAttribute("viewBox", "0 0 12 12");
  s.setAttribute("aria-hidden", "true");
  s.classList.add(cls);
  const p = document.createElementNS(SVG, "path");
  p.setAttribute("d", d);
  s.append(p);
  return s;
}
/** The Bosun's anchor, and the card's buttons. */
const ANCHOR = "M6 1.6a1 1 0 1 0 0 2 1 1 0 1 0 0-2zM6 3.6v6.8M3.8 5h4.4M2 7.2c.4 1.9 2 3.2 4 3.2s3.6-1.3 4-3.2";
const SEND = "M6 10V2.5M2.5 6 6 2.5 9.5 6";
const COPY = "M4 4h6v6H4zM2 8V2h6";
const AGAIN = "M9.5 6a3.5 3.5 0 1 1-1-2.5M9.5 1.8v2.2H7.3";
const FOLD = "M3 4.5 6 7.5 9 4.5";

/** The text Send to Claude puts in the box. */
export function asideDraft(it: Pick<Aside, "question" | "answer">): string {
  return `The Bosun answered a side question of mine.\n\nQ: ${it.question.trim()}\n\nA: ${it.answer.trim()}`;
}

type Slots = { st: HTMLElement; acts: HTMLElement; body: HTMLElement; sig: string };

export class AsidePart {
  private slots = new WeakMap<HTMLElement, Slots>();
  /** Asks this page hears the end of (it asked them, or came back to them). */
  private heard = new Set<string>();
  /** Cards folded to their question line. */
  private folded = new Set<string>();
  private host: AsideHost;

  constructor(host: AsideHost) {
    this.host = host;
  }

  /** Whether /btw can reach a Bosun here: only in the app (a share's guest
   *  has no Bosun of the host's to ask). */
  available(): boolean {
    return transport().kind === "app";
  }

  /** Ask the Bosun `question`; its card comes into the feed. False when it
   *  was not asked (said why). */
  async ask(question: string): Promise<boolean> {
    const surface = this.host.surface();
    if (!surface || !question.trim()) return false;
    let id = "";
    let early: unknown = null;
    const end = (m: unknown) => (id ? this.ended(id, surface, m) : (early = m));
    let r: { id: string; local: boolean };
    try {
      r = await stream<{ id: string; local: boolean }>("chat_btw", { surfaceId: surface, cwd: this.host.cwd(), question: question.trim() }, "onEnd", end);
    } catch (e) {
      this.host.note(`The Bosun was not asked: ${String(e)}`);
      return false;
    }
    id = r.id;
    this.heard.add(id);
    if (r.local && this.host.surface() === surface) {
      this.host.touch(localAside(this.host.chat(), { id, question: question.trim(), state: "asking", answer: "", sources: [], why: "" }));
    }
    if (early) this.ended(id, surface, early);
    return true;
  }

  /** How ask `id` ended, from the app. */
  private ended(id: string, surface: string, m: unknown): void {
    let v: Record<string, unknown>;
    try {
      v = (typeof m === "string" ? JSON.parse(m) : m) as Record<string, unknown>;
    } catch {
      return;
    }
    if (v?.t !== "end" || this.host.surface() !== surface) return;
    const c = this.host.chat();
    const it = c.index.get(`aside:${id}`)?.it;
    if (!it || it.k !== "aside") return;
    // A local card keeps the answer itself; the relay's says so too, but the
    // page shows it at once.
    this.host.touch(localAside(c, { id, question: it.question, ...asideEnd(v) }));
  }

  /** A card still asking that this page does not hear yet (it came back to
   *  the chat, or the app restarted since): follow it now. */
  private follow(it: Aside): void {
    if (it.local || this.heard.has(it.id) || !this.available()) return;
    this.heard.add(it.id);
    const surface = this.host.surface();
    void stream<null>("chat_btw_follow", { surfaceId: surface, id: it.id, question: it.question }, "onEnd", (m) => this.ended(it.id, surface, m)).catch(() => {});
  }

  /** Open card `key` if it is folded (a search jump lands in its answer).
   *  Whether it was. */
  unfold(key: string): boolean {
    if (!this.folded.delete(key)) return false;
    this.host.redraw(key);
    return true;
  }

  // ---- the card ----

  draw(it: Aside): HTMLElement {
    const d = el("div", "chat-aside");
    d.setAttribute("role", "note");
    d.setAttribute("aria-label", "A side question for the Bosun");
    const head = el("div", "chat-aside-head");
    const who = el("span", "chat-aside-who");
    who.append(glyph(ANCHOR, "chat-aside-anchor"), "Bosun");
    who.title = "Asked with /btw: the Bosun answers it, and Claude doesn't see it";
    const st = el("span", "chat-aside-st");
    st.setAttribute("aria-live", "polite");
    const acts = el("span", "chat-aside-acts");
    const by = el("span", "flow-by", "you asked with /btw");
    by.title = who.title;
    head.append(who, by, st, acts);
    const q = el("p", "chat-aside-q", it.question);
    const body = el("div", "chat-aside-body");
    d.append(head, q, body);
    const slots: Slots = { st, acts, body, sig: "" };
    this.slots.set(d, slots);
    this.fill(d, slots, it);
    return d;
  }

  patch(d: HTMLElement, it: Aside): boolean {
    const slots = this.slots.get(d);
    if (!slots) return false;
    this.fill(d, slots, it);
    return true;
  }

  private fill(d: HTMLElement, s: Slots, it: Aside): void {
    if (it.state === "asking") this.follow(it);
    const folded = this.folded.has(it.key);
    const sig = `${it.state}|${it.answer.length}|${it.sources.length}|${it.why}|${folded}`;
    if (sig === s.sig) return;
    s.sig = sig;
    d.dataset.state = it.state;
    d.classList.toggle("folded", folded);
    s.st.className = `chat-aside-st ${it.state}`;
    s.st.replaceChildren();
    if (it.state === "asking") s.st.append(el("span", "chat-aside-spin"), "asking the Bosun…");
    else if (it.state === "failed") s.st.append("no answer");
    s.acts.replaceChildren(...this.actions(it, folded));
    s.body.replaceChildren();
    s.body.hidden = folded || it.state === "asking";
    if (folded) return;
    if (it.state === "failed") {
      s.body.append(el("p", "chat-aside-why", it.why || "The Bosun did not answer."));
    } else if (it.state === "answered") {
      s.body.append(this.host.md(el("div", "chat-aside-a md"), it.answer));
      if (it.sources.length) s.body.append(this.sources(it.sources));
    }
  }

  private sources(list: Source[]): HTMLElement {
    const row = el("div", "chat-aside-srcs");
    row.setAttribute("aria-label", "Sources");
    for (const src of list) row.append(sourceChip(src, (m) => this.host.note(m)));
    return row;
  }

  private actions(it: Aside, folded: boolean): HTMLElement[] {
    const btn = (label: string, d: string, go: () => void, primary = false) => {
      const b = el("button", `chat-shell-btn${primary ? " primary" : " icon"}`);
      b.type = "button";
      b.title = label;
      b.append(glyph(d));
      if (primary) b.append(document.createTextNode(label));
      else b.setAttribute("aria-label", label);
      b.addEventListener("click", go);
      return b;
    };
    const fold = btn(folded ? "Show the answer" : "Fold it to its question", FOLD, () => {
      if (this.folded.has(it.key)) this.folded.delete(it.key);
      else this.folded.add(it.key);
      this.host.redraw(it.key);
    });
    fold.classList.add("chat-aside-fold");
    fold.setAttribute("aria-expanded", String(!folded));
    const out: HTMLElement[] = [];
    if (it.state === "answered") {
      out.push(
        btn("Send to Claude", SEND, () => this.host.draft(asideDraft(it)), true),
        btn("Copy the answer", COPY, () => {
          void navigator.clipboard.writeText(it.answer).then(
            () => this.host.note("Copied the Bosun's answer"),
            () => this.host.note("The answer could not be copied"),
          );
        }),
      );
    } else if (it.state === "failed" && this.available()) {
      out.push(btn("Ask again", AGAIN, () => void this.ask(it.question), true));
    }
    if (it.state !== "asking") out.push(fold);
    return out;
  }
}
