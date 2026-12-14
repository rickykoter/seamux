// The Claude Code update card at the top of the Dock
// (crates/seamux-app/src/update_watch.rs).
//
// When a session shows Claude Code's update notice, the card offers the
// upgrade. Only Upgrade runs `brew upgrade claude-code@latest`, once. Then
// the card lists the sessions still on the old build and what holds each
// one: the app restarts a session with `claude --resume` only once it is at
// rest and its prompt cache has gone cold. Stop restarts leaves them as they
// are. The card hides once every session runs the new build.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";

type Row = { pane: string; name: string; why: string };
type Card = {
  offer: boolean;
  noticed: number;
  upgrading: boolean;
  version: string | null;
  waiting: Row[];
  restarted: number;
  failed: Row[];
  error: string | null;
};

/** The most sessions the card names before it counts the rest. */
const MAX_ROWS = 5;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text = ""): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text) e.textContent = text;
  return e;
}

/** An upward arrow into a tray: a new build to take. */
function mark(): SVGSVGElement {
  const ns = "http://www.w3.org/2000/svg";
  const s = document.createElementNS(ns, "svg");
  s.setAttribute("class", "fda-mark");
  s.setAttribute("viewBox", "0 0 16 16");
  s.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(ns, "path");
  p.setAttribute("d", "M8 11V2.5M4.5 6 8 2.5 11.5 6M2.5 10.5v3h11v-3");
  p.setAttribute("fill", "none");
  p.setAttribute("stroke", "currentColor");
  p.setAttribute("stroke-width", "1.6");
  p.setAttribute("stroke-linecap", "round");
  p.setAttribute("stroke-linejoin", "round");
  s.append(p);
  return s;
}

const plural = (n: number, one: string, many = one + "s") => `${n} ${n === 1 ? one : many}`;

export class UpdateCard {
  readonly el = el("section", "fda cupd");
  private head = el("span");
  private why = el("p", "fda-why");
  private list = el("ul", "cupd-list");
  private say = el("p", "fda-say");
  private go = el("button", "sheet-btn fda-open", "Upgrade");
  private later = el("button", "fda-later", "Not now");
  private card: Card | null = null;

  constructor() {
    this.el.hidden = true;
    this.el.setAttribute("aria-label", "Claude Code update");
    this.el.setAttribute("aria-live", "polite");
    const head = el("h3", "fda-head");
    head.append(mark(), this.head);
    this.say.hidden = true;
    this.go.type = "button";
    this.later.type = "button";
    this.go.addEventListener("click", () => void this.upgrade());
    this.later.addEventListener("click", () => void this.dismiss());
    const acts = el("div", "fda-acts");
    acts.append(this.go, this.later);
    this.el.append(head, this.why, this.list, this.say, acts);
  }

  async start(): Promise<void> {
    void listen<Card>("claude-update", (e) => this.draw(e.payload));
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) void this.read();
    });
    await this.read();
  }

  private async read(): Promise<void> {
    try {
      this.draw(await invoke<Card>("claude_update_card"));
    } catch {
      // An older app without the watch: no card.
    }
  }

  private async upgrade(): Promise<void> {
    this.say.hidden = true;
    this.go.disabled = true;
    this.go.textContent = "Upgrading…";
    try {
      const v = await invoke<string>("claude_update_go");
      this.tell(`Upgraded to ${v}.`);
    } catch (e) {
      this.tell(String(e));
    }
    await this.read();
  }

  private async dismiss(): Promise<void> {
    const moving = !!this.card?.version;
    try {
      await invoke(moving ? "claude_update_stop" : "claude_update_later");
    } catch (e) {
      this.tell(`Could not: ${String(e)}`);
      return;
    }
    if (!moving) this.el.hidden = true;
  }

  private tell(text: string): void {
    this.say.textContent = text;
    this.say.hidden = false;
  }

  private rows(rows: Row[], failed: boolean): HTMLLIElement[] {
    return rows.slice(0, MAX_ROWS).map((r) => {
      const li = el("li", failed ? "cupd-row bad" : "cupd-row");
      li.append(el("span", "cupd-name", r.name || r.pane.slice(0, 8)), el("span", "cupd-why", r.why));
      return li;
    });
  }

  private draw(c: Card): void {
    this.card = c;
    const moving = !!c.version;
    if (!c.offer && !moving && !c.upgrading && !c.error) {
      this.el.hidden = true;
      return;
    }
    this.el.hidden = false;
    this.go.hidden = !(c.offer || c.upgrading || (c.error && !moving));
    this.go.disabled = c.upgrading;
    this.go.textContent = c.upgrading ? "Upgrading…" : c.error ? "Try again" : "Upgrade";
    this.later.hidden = c.upgrading;
    this.later.textContent = moving ? "Stop restarts" : "Not now";
    this.later.title = moving ? "Leave the sessions still on the old build as they are" : "Hide this until the app restarts";
    if (c.error) this.tell(c.error);
    if (moving && !c.offer) {
      this.head.textContent = `Moving sessions to Claude Code ${c.version}`;
      const parts = [`${plural(c.restarted, "session")} restarted`, `${c.waiting.length} waiting`];
      if (c.failed.length) parts.push(`${c.failed.length} failed`);
      this.why.textContent =
        `${parts.join(", ")}. A session restarts with claude --resume once it is at rest and its prompt cache has gone cold, so the restart costs nothing extra.`;
      const rows = [...this.rows(c.failed, true), ...this.rows(c.waiting, false)];
      const more = c.waiting.length + c.failed.length - rows.length;
      if (more > 0) rows.push(el("li", "cupd-more", `and ${more} more`));
      this.list.replaceChildren(...rows);
      this.list.hidden = rows.length === 0;
      return;
    }
    this.head.textContent = c.upgrading ? "Upgrading Claude Code" : "Claude Code has an update";
    this.why.textContent =
      `${plural(c.noticed, "session")} ${c.noticed === 1 ? "shows" : "show"} the update notice. ` +
      "Upgrade runs brew upgrade claude-code@latest once. Each session then restarts on the new build with claude --resume, " +
      "but only when it is at rest and its prompt cache has gone cold.";
    this.list.replaceChildren();
    this.list.hidden = true;
  }
}
