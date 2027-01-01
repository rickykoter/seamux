// A workspace on the phone (plan phone-access), full screen: its chat, its
// terminal and its pages, one at a time. The chat is the app's own view
// (chat.ts), on the phone's transport; the terminal is phone_terminal.ts.
import { ChatView } from "./chat";
import { ChatCards } from "./chat_cards";
import { own, setTransport } from "./chat_transport";
import { find as matching, type Pane, type Row } from "./phone_board_model";
import { GoBar, Line, type PhoneBoard } from "./phone_board";
import { phoneTransport } from "./phone_chat_transport";
import { arrange, button, el, icon, say as put, sheet, type Icon } from "./phone_dom";
import { PagesList } from "./phone_pages";
import { PhoneTerminal } from "./phone_terminal";
import { promptRenameWorkspace } from "./renamews";
import { say, setLevel } from "./tuck";
import { invoke } from "@tauri-apps/api/core";

type Part = "chat" | "terminal" | "pages";
const PARTS: [Part & Icon, string][] = [["chat", "Chat"], ["terminal", "Terminal"], ["pages", "Pages"]];
/** While a chat's lines keep coming, its charts settle this much later. */
const SETTLE_MS = 500;

if (!own()) setTransport(phoneTransport);

/** The app's chat view, with its cards, as a phone has it. `cwd` is where the
 *  chat shown works. */
export function phoneChat(cwd: () => string): ChatView {
  const v = new ChatView();
  v.foldLasting = true;
  v.onNote = (m) => say(m);
  v.onUndoable = (text, undo) => say(text, { label: "Undo", run: () => void undo().then((m) => say(m), (e) => say(`Couldn't undo: ${String(e)}`, undefined, true)) });
  v.onTerminal = () => say("That runs in Claude's own terminal. Hand this chat over to one on your Mac.");
  v.onShell = () => say("This chat's shell opens on your Mac only.");
  const cards = new ChatCards({
    draft: (text) => v.draft(text),
    openPage: (path, title) => void phoneTransport.openPage(path, title),
    openWeb: (url) => void phoneTransport.follow(url),
    cwd,
    note: (m) => say(m),
    items: () => v.items(),
    whole: () => v.whole(),
    jumped: () => v.jumped(),
  });
  v.decorate = (it, node) => cards.decorate(it, node);
  v.hasOutCard = (it) => cards.hasCard(it);
  v.outCard = (it) => cards.card(it);
  v.outCardVisible = (it) => cards.cardVisible(it);
  v.chartCard = (id, key) => cards.chartFor(id, key);
  let later: ReturnType<typeof setTimeout> | undefined;
  v.onState = (c, surface) => {
    clearTimeout(later);
    // The newest mention of each chart draws its card whole.
    later = setTimeout(() => cards.settle(c.items, `${surface}\n${c.last}`), SETTLE_MS);
  };
  // A phone's keyboard has no Shift+Enter: its Enter is a new line, and
  // the button sends. An open menu still takes it as its pick.
  v.el.addEventListener("keydown", (e) => {
    const box = e.target as HTMLElement;
    if (e.key !== "Enter" || !box.matches("textarea.chat-input") || v.el.querySelector(".chat-slash:not([hidden])")) return;
    e.stopPropagation();
  }, true);
  return v;
}

/** The chat's own button for its outline, when it has one to show. */
export function outlineOf(el: HTMLElement): HTMLButtonElement | null {
  return el.querySelector<HTMLButtonElement>(".chat-view .chat-map-open:not([hidden])");
}

export class PhoneWorkspace {
  readonly el = el("section", "page work");
  private readonly flag = el("i", "flag");
  private readonly name = el("b");
  private readonly sub = el("span");
  private readonly title = el("h1");
  private readonly parts = el("div", "parts");
  private readonly picks = new Map<Part, HTMLButtonElement>();
  private readonly chats = el("div", "chips");
  private readonly chips = new Map<string, HTMLButtonElement>();
  private readonly body = el("div", "body");
  private readonly none = el("p", "calm");
  private readonly make = button("txt", "Start a chat", () => void this.startChat());
  private readonly goBar: GoBar;
  private readonly list = new PagesList();
  private view: ChatView | null = null;
  private id = "";
  private away = false;
  private readonly term = new PhoneTerminal();
  /** The part each workspace was last on, and its pane of each. */
  private readonly partOf = new Map<string, Part>();
  private readonly paneOf = { chat: new Map<string, string>(), terminal: new Map<string, string>() };
  /** A chat just started, until the wall lists it. */
  private starting = false;
  /** Go to another place; `over` puts it in this one's stead. */
  go: (to: string, over?: boolean) => void = () => {};
  back: () => void = () => {};

  constructor(private readonly board: PhoneBoard) {
    const top = el("header", "top"), back = button("ic", "", () => this.back()), menu = button("ic", "", () => this.menu());
    const nm = button("nm", "", () => this.switch());
    back.append(icon("back"));
    back.setAttribute("aria-label", "Back to the board");
    menu.append(icon("dots"));
    menu.setAttribute("aria-label", "Workspace actions");
    const words = el("span", "nm-w"), first = el("span", "nm-1");
    first.append(this.name, icon("down", 16));
    words.append(first, this.sub);
    nm.append(this.flag, words);
    nm.setAttribute("aria-haspopup", "dialog");
    this.title.append(nm);
    top.append(back, this.title, this.parts, menu);
    this.parts.setAttribute("role", "group");
    this.parts.setAttribute("aria-label", "Show");
    for (const [p, label] of PARTS) {
      const b = button("", "", () => {
        this.partOf.set(this.id, p);
        this.draw();
      });
      b.append(icon(p, 20));
      b.setAttribute("aria-label", label);
      this.picks.set(p, b);
      this.parts.append(b);
    }
    this.chats.setAttribute("role", "group");
    this.goBar = new GoBar(board);
    this.list.go = (to) => this.go(to);
    this.el.append(top, this.chats, this.body, this.goBar.el);
  }

  /** Show workspace `id`; `again` when it is come back to from one of its pages. */
  open(id: string, again = false): void {
    this.id = id;
    const panes = this.board.panesIn(id);
    // What asks comes first: a terminal's question is only in its terminal.
    const asks = panes.find((p) => p.asks && p.chat) ?? panes.find((p) => p.asks || p.held);
    if (asks && !again) {
      const part = asks.chat ? "chat" : "terminal";
      this.partOf.set(id, part);
      this.paneOf[part].set(id, asks.surface);
    }
    this.draw();
    this.title.querySelector("button")!.focus({ preventScroll: true });
  }

  /** Another page shows: this one stops listening. */
  leave(): void {
    this.id = "";
    this.view?.stop();
    this.term.stop();
    this.list.leave();
  }

  offline(away: boolean): void {
    this.away = away;
    this.term.offline(away);
    if (this.id) this.draw();
  }

  private row(): Row | null {
    return this.board.row(this.id);
  }

  private part(): Part {
    const chosen = this.partOf.get(this.id);
    if (chosen) return chosen;
    const panes = this.board.panesIn(this.id);
    return panes.some((p) => !p.chat) && !panes.some((p) => p.chat) ? "terminal" : "chat";
  }

  draw(): void {
    if (!this.id || !this.board.has) return;
    const r = this.row(), panes = this.board.panesIn(this.id), part = this.part();
    const all = part === "pages" ? [] : panes.filter((p) => p.chat === (part === "chat"));
    this.flag.style.setProperty("--w", r?.color || "var(--role-edge)");
    put(this.name, r?.name ?? "Closed workspace");
    put(this.sub, // Most branches are the workspace's own name after a prefix, and it is above.
      r ? [r.kind !== "attend" && panes.some((p) => p.asks) ? "waiting for you" : this.board.stateWords(r, Date.now()), r.branch.split("/").pop() === r.name ? "" : r.branch].filter(Boolean).join(" · ") : "It is no longer open on your Mac");
    for (const [p, b] of this.picks) b.setAttribute("aria-pressed", String(p === part));
    const on = all.find((p) => part !== "pages" && p.surface === this.paneOf[part].get(this.id)) ?? all[0];
    if (on?.chat) this.starting = false;
    this.chats.hidden = all.length < 2;
    if (part !== "pages" && !this.chats.hidden) this.drawChips(part, all, on);
    if (!on?.chat) this.view?.stop();
    if (!on || on.chat) this.term.stop();
    if (part !== "pages") this.list.leave();
    if (on) {
      const v = on.chat ? this.chat() : this.term;
      if (v.el.parentElement !== this.body) this.body.replaceChildren(v.el);
      // Shown once it is on the page: a terminal is measured as it opens.
      if (v instanceof PhoneTerminal) v.show(on.surface);
      else v.show(on.surface, on.cwd);
    } else if (part === "pages" && r) {
      if (this.list.el.parentElement !== this.body) this.body.replaceChildren(this.list.el);
      this.list.show(this.id, panes[0]?.cwd ?? "", this.away);
    } else {
      put(this.none, part === "pages" ? "It has no pages here." : part === "terminal" ? "No terminal is open here." : this.starting ? "Starting a chat…" : "No chat is open here.");
      this.make.hidden = part !== "chat" || this.starting || this.away || !panes.length;
      arrange(this.body, [this.none, this.make]);
    }
    this.goBar.draw(r, this.away);
  }

  private drawChips(part: "chat" | "terminal", chats: Pane[], on: Pane): void {
    this.chats.setAttribute("aria-label", part === "chat" ? "Chats" : "Terminals");
    for (const s of this.chips.keys()) if (!chats.some((p) => p.surface === s)) this.chips.delete(s);
    arrange(this.chats, chats.map((p, i) => {
      let b = this.chips.get(p.surface);
      if (!b) {
        this.chips.set(p.surface, (b = button("chip", "", () => {
          this.paneOf[p.chat ? "chat" : "terminal"].set(this.id, p.surface);
          this.draw();
        })));
      }
      put(b, `${p.label && p.label !== "Chat" ? p.label : `${p.chat ? "Chat" : "Terminal"} ${i + 1}`}${p.asks || p.held ? ", asks" : ""}`);
      b.setAttribute("aria-pressed", String(p === on));
      return b;
    }));
  }

  private async startChat(): Promise<void> {
    const id = this.id, cwd = this.board.panesIn(id)[0]?.cwd;
    if (!cwd || this.starting) return;
    this.starting = true;
    this.draw();
    try {
      this.paneOf.chat.set(id, await invoke<string>("chat_start", { workspaceId: id, cwd, harness: null, profile: null, model: null, resume: null }));
      // The wall lists it in a moment. Should it not, the button comes back.
      setTimeout(() => {
        this.starting = false;
        this.draw();
      }, 8000);
    } catch (e) {
      this.starting = false;
      say(`The chat did not start: ${e instanceof Error ? e.message : String(e)}`, undefined, true);
      this.draw();
    }
  }

  // ---- the chat ----

  private chat(): ChatView {
    return (this.view ??= phoneChat(() => this.board.panesIn(this.id)[0]?.cwd ?? ""));
  }

  // ---- the sheets ----

  private switch(): void {
    const find = el("input", "find");
    sheet("Workspaces", (into, close) => {
      const now = Date.now(), all: [Row, HTMLElement][] = [], none = el("p", "calm", "No workspace matches.");
      find.type = "search";
      find.placeholder = "Find a workspace";
      find.setAttribute("aria-label", "Find a workspace");
      find.addEventListener("input", () => {
        const hits = new Set(matching(all.map(([r]) => r), find.value));
        for (const [r, e] of all) e.hidden = !hits.has(r);
        none.hidden = hits.size > 0;
      });
      none.hidden = true;
      into.append(none);
      for (const r of this.board.order()) {
        const l = new Line();
        l.set(r, false, this.board.stateWords(r, now), false);
        all.push([r, l.el]);
        if (r.id === this.id) {
          l.el.setAttribute("aria-current", "page");
          requestAnimationFrame(() => l.el.scrollIntoView({ block: "nearest" }));
        }
        l.press = () => {
          close();
          if (r.id !== this.id) this.go(`ws/${r.id}`, true);
        };
        into.append(l.el);
      }
    }, find);
  }

  private menu(): void {
    const r = this.row();
    if (!r) return;
    sheet(r.name, (into, close) => {
      const item = (label: string, note: string, run: () => void) => {
        const b = button("act", "", () => {
          close();
          run();
        });
        b.append(el("b", "", label), el("span", "", note));
        b.disabled = this.away;
        into.append(b);
      };
      const outline = outlineOf(this.body);
      if (outline) item("Outline", "Go to a place in this chat", () => outline.click());
      item("Rename", "The name stays when the branch changes", () => void promptRenameWorkspace(r.id, r.name));
      item("Hide until it needs you", "It comes back by itself", () => void setLevel(r.id, r.name, "mute", undefined));
      item("Hide until you bring it back", "Find it in the app under Hidden", () => void setLevel(r.id, r.name, "tuck", undefined));
    });
  }
}
