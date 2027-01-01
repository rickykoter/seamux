import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { reflow } from "./reflow";

/** What a refusal the person can override starts with (chat_app.rs CONFIRM). */
const CONFIRM = "confirm: ";
import { flagOf, nearAttend, needsPerson, type Frame as WallFrame, type Tile } from "./tiles";
import { Wake } from "./wake";
import { TermSlot } from "./native";
import { openShare, shareItem } from "./sharechip";
import { splitter } from "./splitter";
import { familyOf, memberState, type FamilyBrief } from "./family";
import { pointNub } from "./menunub";
import { face, GROUPS, groupOf, jump, ordered, round, WAKE, type GroupId } from "./sheetgroups";
import { fileBody, pageBody, webBody, webLabel } from "./page_body";
import { GLYPH, glyphSvg, UNGATED, vendorOf, vendorTip, type Vendor } from "./glyphs";
import { placeFor } from "./linkroute";

/** What a new session opens as (crew's prefs.json): read again each time
 *  the History menu opens, so the New workspace form's pick shows here. */
let newView = "chat";
const readView = (): Promise<void> => invoke<string>("new_session_view_get").then((v) => void (newView = v), () => {});
void readView();
import { NavBar, moveFrame, sendTo } from "./navbar";
import { NavStack, pagePath, samePage, type Stop } from "./navstack";
import { awayLabel, openElsewhere, openFramed, type Away } from "./panelinks";
import { chatFlow } from "./chat_rail";
import { promptRenameWorkspace } from "./renamews";
import { quietSea, setQuietSea } from "./chat_sea_look";
import { glide } from "./motion";

/** An intent-server page: a plan, a review, an ask, a sub-agent's transcript or a run. */
export type Page = {
  /** /plan/<slug>, /review/<id>, /ask/<id>, /agent/<session>/<id> or /run/<session>/<id>. */
  path: string;
  title: string;
  /** The workspace it belongs to: its agent's chat shows beside the page. */
  workspace?: string;
  /** A worktree directory, when the workspace is not known (a Wake row): the pane working in it. */
  dir?: string;
};

/** A file the sheet shows itself: an image, a sandboxed HTML page or a PDF. */
export type Shown = { kind: "image" | "video" | "html" | "pdf" | "bpmn"; title: string; data: string };

const SVG = "http://www.w3.org/2000/svg";

/** `c` when it is a plain hex colour, else "": it lands in a style. */
function hexOf(c: string | null | undefined): string {
  return c && /^#[0-9a-f]{3,8}$/i.test(c) ? c : "";
}

function mark(d: string): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 10 10");
  svg.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(SVG, "path");
  p.setAttribute("d", d);
  svg.append(p);
  return svg;
}

/** An installed Ollama model that can call tools (crew-core ollama.rs Model). */
type LocalModel = { tag: string; bytes: number; heavy: boolean };

/** Where the chat's share of the width was kept before splitter.ts. */
const SPLIT_KEY = "seamux.sheet.chat";
/** The chat pane at its full reading column: chat.css's 780px column, its two
 *  16px gutters and the pane's 1px edge. Wider only adds gutter, so the
 *  divider catches here. */
const CHAT_FIT = 780 + 2 * 16 + 1;
/** The most of the sheet a drag gives the chat: CHAT_FIT is in reach on a
 *  14-inch Mac (1512px, the board at its default width). */
const CHAT_MOST = 0.7;
/** How far the pointer pulls before the divider lets go of it, in px. */
const CHAT_HOLD = 22;

/** sessions.rs SessionRow. */
type SessionRow = { id: string; cwd: string; updated: number; active: boolean; label: string };

const ageOf = (secs: number): string => {
  const d = Math.max(0, Date.now() / 1000 - secs);
  return d < 3600 ? `${Math.floor(d / 60)}m` : d < 86400 ? `${Math.floor(d / 3600)}h` : `${Math.floor(d / 86400)}d`;
};

/** What a pane's tab says: a Claude by its state (and how long it has
 *  waited), a terminal by what it runs. */
function tabView(p: Tile): { cls: string; name: string; state: string; tip: string; vendor?: Vendor | null; ungated?: boolean } {
  if (p.agent && p.state !== "ended") {
    const vendor = vendorOf(p.agent, p.model, p.profile);
    const v = vendorTip(p.model, p.profile, p.slots, p.ungated);
    // A chat pane says so: beside Claude's terminal it would read the same.
    const who = p.view === "chat" ? "Chat" : p.agent === "claude" ? "Claude" : p.agent;
    // A held command needs you as Claude's own question does.
    const held = needsPerson(p) && p.state !== "needs_input";
    const waiting = p.state === "needs_input" || held;
    const wait = p.state === "needs_input" && p.since > 0 ? ageOf(p.since / 1000) : "";
    // A working Claude with a task list says how far it is ("3/5").
    const done = p.state === "working" && p.progress ? p.progress.split(" · ")[0] : "";
    // Waiting says so in words beside its amber dot, never by colour alone;
    // how long it has waited is the tooltip's (an age here would freeze).
    const st = waiting ? "needs you" : done;
    const said = held ? "needs you · a command waits on your OK" : waiting ? "needs you" : p.state.replace("_", " ");
    const tasks = p.progress ? " · " + p.progress : "";
    return { cls: `agent ${waiting ? "needs_input" : p.state}`, name: who, state: st, vendor, ungated: !!p.ungated,
      tip: `${who}${v} · ${said}${wait ? " for " + wait : ""}${tasks}${p.topic ? " · " + p.topic : ""}` };
  }
  // A terminal's stock title says nothing; the folder it is in does.
  const dir = p.cwd.replace(/\/+$/, "").split("/").pop() || "";
  const runs = p.running || (p.label && p.label !== "Terminal" ? p.label : "") || dir || "terminal";
  // A watcher or server that died: what ran, how it ended, and when.
  if (p.exited && !p.running) {
    const ended = `${p.exited.command} exited${p.exited.code !== null ? " " + p.exited.code : ""}, ${ageOf(p.exited.at / 1000)} ago`;
    return { cls: "term bell exited", name: ended, state: "", tip: `Terminal · ${ended}${p.cwd ? " · " + p.cwd : ""}` };
  }
  return { cls: `term${p.bell ? " bell" : ""}`, name: runs, state: "", tip: `Terminal · ${runs}${p.cwd ? " · " + p.cwd : ""}` };
}

/** A workspace's family context, passed from Sheet to Chat's toolbar. */
type KinState = { fam: FamilyBrief; member: FamilyBrief["members"][number] };

/** Toolbar width tiers: controls move into the overflow menu as space narrows. */
type BarTier = "narrow" | "medium" | "wide";

function tierOf(w: number, current: BarTier, init = false): BarTier {
  if (w <= 0) return current;
  if (init) return w < 500 ? "narrow" : w < 780 ? "medium" : "wide";
  // 16px hysteresis band prevents boundary flicker while dragging the splitter.
  if (current === "narrow") return w >= 788 ? "wide" : w >= 508 ? "medium" : "narrow";
  if (current === "wide") return w < 492 ? "narrow" : w < 772 ? "medium" : "wide";
  return w < 492 ? "narrow" : w >= 788 ? "wide" : "medium";
}

/** Slide `el` in from `dx` px to its place, 180ms: a switch that says
 *  where it went (the board is left, so a workspace comes from the left;
 *  the Wake from the right). Never under reduced motion (ADR 0021), and a
 *  second switch mid-slide starts from where the first one is. */
function slideIn(el: HTMLElement, dx: number): void {
  if (matchMedia("(prefers-reduced-motion: reduce)").matches || !el.isConnected) return;
  for (const a of el.getAnimations()) if (a.id === "switch-slide") a.cancel();
  const a = el.animate(
    [{ transform: `translateX(${dx}px)`, opacity: 0.35 }, { transform: "none", opacity: 1 }],
    { duration: 180, easing: "cubic-bezier(0.23, 1, 0.32, 1)" },
  );
  a.id = "switch-slide";
}

/** A menu's header: what the menu acts on, quiet, above its items. */
function menuHead(text: string): HTMLElement {
  const h = document.createElement("div");
  h.className = "menu-h";
  h.setAttribute("role", "presentation");
  h.textContent = text;
  return h;
}

/** The agent's chat beside a page: its pane, live, with Jump (and a reply
 *  box when the live pane fails). */
class Chat {
  el = document.createElement("section");
  /** The Dock's sheet tools adopted into this toolbar (sheet.ts Sheet). */
  private extra: { say: HTMLElement; wake: HTMLButtonElement; lookout: HTMLButtonElement; away: HTMLButtonElement } | null = null;
  /** Where you are: a swatch of the workspace's colour at the head of the
   *  tab row (the sheet's --ws, Sheet.paintWs). The window's bar names it
   *  (index.html #here); here the swatch ties the row to that name and
   *  costs the crowded row no width. Its tooltip names it too. */
  private wsEl = document.createElement("span");
  /** Plan family switcher chip, kept in place before the tabs. */
  private kinWrap = document.createElement("span");
  private kin: KinState | null = null;
  private kinSig = "";
  /** A family member was picked: the sheet moves to that workspace. */
  onKinPick: (ws: string) => void = () => {};

  /** Take the sheet's own tools into the toolbar. */
  adopt(tools: { say: HTMLElement; wake: HTMLButtonElement; lookout: HTMLButtonElement; away: HTMLButtonElement }): void {
    this.extra = tools;
    if (!this.bar.hidden && this.shown) this.redrawKeepingFocus(this.shown);
  }

  /** Redraw the toolbar while keeping keyboard focus inside an open popover or on a toolbar button. */
  private redrawKeepingFocus(t: Tile): void {
    const active = document.activeElement as HTMLElement | null;
    const inBar = !!active && this.bar.contains(active) && !this.tabsEl.contains(active);
    let menuSel = "";
    let itemIdx = -1;
    let btnSel = "";
    if (inBar && active) {
      const menu = active.closest<HTMLElement>(".sheet-chat-sess-list, .sheet-chat-more-menu, .sheet-kin-menu");
      if (menu) {
        menuSel = menu.classList.contains("sheet-chat-sess-list") ? ".sheet-chat-sess-list"
          : menu.classList.contains("sheet-chat-more-menu") ? ".sheet-chat-more-menu" : ".sheet-kin-menu";
        const items = [...menu.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
        itemIdx = items.indexOf(active as HTMLButtonElement);
      } else {
        for (const cls of [".sheet-kin-btn", ".sheet-chat-resume", ".sheet-chat-tty", ".sheet-chat-handover",
          ".sheet-chat-reopen", ".sheet-chat-hist", ".sheet-wake-btn", ".sheet-chat-more"]) {
          if (active.closest(cls)) { btnSel = cls; break; }
        }
      }
    }
    this.drawSessions(t);
    if (menuSel && itemIdx >= 0) {
      const next = [...this.bar.querySelectorAll<HTMLButtonElement>(`${menuSel} button:not(:disabled)`)];
      const trig = menuSel === ".sheet-chat-sess-list" ? ".sheet-chat-hist" : menuSel === ".sheet-chat-more-menu" ? ".sheet-chat-more" : ".sheet-kin-btn";
      (next[Math.min(itemIdx, next.length - 1)] ?? this.bar.querySelector<HTMLButtonElement>(trig))?.focus();
    } else if (btnSel) {
      this.bar.querySelector<HTMLButtonElement>(btnSel)?.focus();
    }
  }

  /** Redraw the overflow menu if it is open and Sheet changed its extra tools,
   *  keeping keyboard focus inside the menu or on its trigger. */
  syncExtra(): void {
    if (this.openMenu === "more" && !this.bar.hidden && this.shown) this.redrawKeepingFocus(this.shown);
  }

  /** Update the workspace's plan family switcher in the toolbar. */
  setKin(kin: KinState | null): void {
    const sig = kin
      ? JSON.stringify([kin.fam.parent, kin.fam.done, kin.fam.total, kin.member.slug,
        kin.fam.members.map((m) => [m.slug, m.role, m.phase, m.n, m.total, m.open, m.ready, m.go, m.ws, m.waits])])
      : "";
    if (sig === this.kinSig) return;
    this.kinSig = sig;
    this.kin = kin;
    if (!kin && this.openMenu === "kin") this.openMenu = "none";
    if (!this.bar.hidden && this.shown) this.redrawKeepingFocus(this.shown);
  }

  /** Keys to the pane: its live terminal. False while it is not up yet. */
  focusTerm(): boolean {
    if (this.term.isNative() || this.term.isChat()) {
      this.term.focus();
      return this.term.el.contains(document.activeElement);
    }
    return false;
  }

  /** Its worktree in VS Code (the Dock's "Open in" menu). */
  openCode(): void {
    void openInVSCode(this.shown?.cwd ?? "", (m) => (this.note.textContent = m));
  }
  private body = document.createElement("div");
  /** The pane, live where it is tmux-backed: click into it and keys go to the agent. */
  private term = new TermSlot();
  /** For a pane the app cannot draw (not tmux-backed): why. */
  private plain = document.createElement("div");
  private note = document.createElement("span");
  /** The pane of a chat this sheet just started: shown once it appears. */
  private want = "";
  surface = "";
  private last = "";
  /** Claude sessions of the shown workspace: resume the newest in a shell, swap to another in Claude. */
  private bar = document.createElement("div");
  private sessions: SessionRow[] = [];
  private sessSig = "";
  private sessKey = "";
  private sessAt = 0;
  /** Which toolbar popover is currently open (at most one at a time). */
  private _openMenu: "none" | "history" | "more" | "kin" = "none";
  private get openMenu(): "none" | "history" | "more" | "kin" { return this._openMenu; }
  private set openMenu(v: "none" | "history" | "more" | "kin") {
    this._openMenu = v;
    if (v !== "more") Object.assign(this.local, { open: false, models: null, why: "" });
    document.body.classList.toggle("sheet-menu-open", v !== "none");
  }
  /** Width tier of the toolbar, updated by ResizeObserver. */
  private tier: BarTier = "medium";
  private tierReady = false;
  /** Last pane mode signature drawn in the toolbar. */
  private barKey = "";
  /** A native session is starting: its buttons wait. */
  private starting = false;
  /** The tile last shown, to redraw the session bar when the pane's kind is known. */
  private shown: Tile | null = null;
  /** One tab per live pane in the workspace, in the order they first showed up. */
  private tabsWrap = document.createElement("div");
  private tabsEl = document.createElement("div");
  private tabsPrev = document.createElement("button");
  private tabsNext = document.createElement("button");
  private panes: Tile[] = [];
  private order: string[] = [];
  private tabSig = "";
  /** The pane and state the row last scrolled to, so a redraw for another pane's
   *  state leaves the scroll alone, while the active tab growing brings it into view. */
  private scrolledSig = "";
  /** A tab was opened: the sheet shows that pane. */
  onPick: (surface: string) => void = () => {};

  constructor() {
    this.el.className = "sheet-chat";
    this.wsEl.className = "sheet-ws";
    const dot = document.createElement("i");
    dot.className = "sheet-ws-dot";
    dot.setAttribute("aria-hidden", "true");
    this.wsEl.append(dot);
    this.kinWrap.className = "sheet-kin-wrap";
    this.kinWrap.hidden = true;
    this.tabsWrap.className = "sheet-chat-tabs-wrap";
    this.tabsPrev.type = "button";
    this.tabsPrev.className = "sheet-chat-tabs-nav prev";
    this.tabsPrev.title = "Show earlier tabs";
    this.tabsPrev.setAttribute("aria-label", this.tabsPrev.title);
    this.tabsPrev.hidden = true;
    this.tabsPrev.append(mark("M6.5 2.5 3.5 5l3 2.5"));
    this.tabsPrev.addEventListener("click", () => {
      this.tabsEl.scrollBy({ left: -140, behavior: glide() });
      window.setTimeout(() => this.clip(), 180);
    });
    this.tabsNext.type = "button";
    this.tabsNext.className = "sheet-chat-tabs-nav next";
    this.tabsNext.title = "Show later tabs";
    this.tabsNext.setAttribute("aria-label", this.tabsNext.title);
    this.tabsNext.hidden = true;
    this.tabsNext.append(mark("M3.5 2.5 6.5 5l-3 2.5"));
    this.tabsNext.addEventListener("click", () => {
      this.tabsEl.scrollBy({ left: 140, behavior: glide() });
      window.setTimeout(() => this.clip(), 180);
    });
    this.tabsWrap.append(this.tabsPrev, this.tabsEl, this.tabsNext);
    this.bar.className = "sheet-chat-sessions";
    this.bar.dataset.tier = this.tier;
    this.bar.hidden = true;
    this.bar.append(this.wsEl, this.kinWrap, this.tabsWrap);
    // Any toolbar popover closes on an outside press, outside focus (such as Cmd+K Palette
    // or Cmd+B Bosun opening), or window blur.
    document.addEventListener("pointerdown", (e) => {
      if (this.openMenu === "none" || !this.shown) return;
      const target = e.target as Element | null;
      if (target?.closest?.(".sheet-chat-sess-list, .sheet-chat-hist, .sheet-chat-more-menu, .sheet-chat-more, .sheet-kin-menu, .sheet-kin-btn")) return;
      this.openMenu = "none";
      this.drawSessions(this.shown);
    });
    document.addEventListener("focusin", (e) => {
      if (this.openMenu === "none" || !this.shown) return;
      if (this.bar.contains(e.target as Node | null)) return;
      this.openMenu = "none";
      this.drawSessions(this.shown);
    });
    window.addEventListener("blur", () => {
      if (this.openMenu === "none" || !this.shown) return;
      this.openMenu = "none";
      this.drawSessions(this.shown);
    });
    // Escape inside the toolbar (trigger or popover, including menus whose items are all
    // disabled) closes the popover before main.ts hides the window, without intercepting
    // overlays outside the toolbar (Palette, Bosun, New Workspace).
    this.bar.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || this.openMenu === "none" || !this.shown) return;
      e.preventDefault();
      e.stopPropagation();
      const trig = this.openMenu === "history" ? ".sheet-chat-hist" : this.openMenu === "more" ? ".sheet-chat-more" : ".sheet-kin-btn";
      this.openMenu = "none";
      this.drawSessions(this.shown);
      this.bar.querySelector<HTMLButtonElement>(trig)?.focus();
    });
    // Track pane and tab-strip width so controls move into the overflow menu and tab fades stay current.
    if (typeof ResizeObserver !== "undefined") {
      const ro = new ResizeObserver((entries) => {
        for (const entry of entries) {
          if (entry.target === this.el) {
            const w = entry.contentRect.width || this.el.clientWidth;
            const next = tierOf(w, this.tier, !this.tierReady);
            if (w > 0) this.tierReady = true;
            if (next !== this.tier) {
              this.tier = next;
              this.bar.dataset.tier = next;
              if (!this.bar.hidden && this.shown) this.redrawKeepingFocus(this.shown);
            }
          }
        }
        this.clip();
      });
      ro.observe(this.el);
      ro.observe(this.tabsEl);
    }
    this.tabsEl.className = "sheet-chat-tabs";
    this.tabsEl.setAttribute("role", "tablist");
    this.tabsEl.setAttribute("aria-label", "Panes in this workspace");
    this.tabsEl.addEventListener("keydown", (e) => this.tabKey(e));
    this.tabsEl.addEventListener("scroll", () => this.clip(), { passive: true });
    // A mouse wheel scrolls the row sideways: it has no other way to.
    this.tabsEl.addEventListener("wheel", (e) => {
      if (Math.abs(e.deltaY) <= Math.abs(e.deltaX) || this.tabsEl.scrollWidth <= this.tabsEl.clientWidth) return;
      this.tabsEl.scrollLeft += e.deltaY;
      e.preventDefault();
    });
    this.body.className = "sheet-chat-body";
    this.note.className = "sheet-chat-note";
    // Live by default; the plain text only when frames fail.
    const live = (on: boolean) => {
      this.term.el.hidden = !on;
      this.body.hidden = on;
      if (!on) this.last = "";
    };
    live(true);
    this.term.onTrouble = (bad) => live(!bad);
    this.term.onNote = (m) => (this.note.textContent = m);
    this.term.onHandover = (command) => {
      if (this.shown) void this.toTerminal(this.shown, false, command);
    };
    this.term.onMode = () => {
      if (!this.shown) return;
      this.redrawKeepingFocus(this.shown);
      this.drawPlain(this.shown);
    };
    this.plain.className = "sheet-chat-plain";
    this.plain.hidden = true;
    this.el.append(this.bar, this.term.el, this.plain, this.body, this.note);
  }

  /** A pane that is not tmux-backed has no live terminal here: say so. */
  private drawPlain(_t: Tile): void {
    const on = this.term.ready() && !this.term.isNative() && !this.term.isChat();
    this.plain.hidden = !on;
    if (!on) return;
    const say = document.createElement("p");
    say.textContent = "This pane isn't a native session, so it can't be drawn here.";
    this.plain.replaceChildren(say);
  }

  stopTerm(): void {
    this.term.stop();
  }

  /** The toolbar's Split terminal: the chat's ⌘J shell under it, or hidden
   *  again. A pane the slot does not show as a chat yet is shown as one. */
  private splitTerm(t: Tile): void {
    if (!this.term.isChat()) return this.reloadChat(t);
    if (this.term.termShown()) this.term.toggleTerm();
    else this.term.openShell();
  }

  /** Show chat pane `t` again from scratch: its view lets go and attaches
   *  to the relay anew. */
  private reloadChat(t: Tile): void {
    this.openMenu = "none";
    this.term.stop();
    this.term.show(t.surface, { cwd: t.cwd });
    this.term.focus();
  }

  /** Load the workspace's sessions when the pane or what it runs changes, and now and then. */
  private loadSessions(t: Tile): void {
    const key = `${t.workspace}|${t.surface}|${t.agent && t.state !== "ended" ? (t.state === "working" ? "busy" : "agent") : "shell"}`;
    const keyChanged = key !== this.sessKey;
    if (!keyChanged && Date.now() - this.sessAt < 15000) return;
    this.sessKey = key;
    this.sessAt = Date.now();
    if (keyChanged && this.openMenu === "history") this.openMenu = "none";
    void invoke<SessionRow[]>("workspace_sessions", { workspace: t.workspace }).then(
      (rows) => {
        if (this.sessKey !== key) return;
        const sig = JSON.stringify(rows);
        if (!keyChanged && sig === this.sessSig) return;
        this.sessSig = sig;
        this.sessions = rows;
        this.redrawKeepingFocus(t);
      },
      () => {
        if (this.sessKey !== key) return;
        if (!keyChanged && this.sessSig === "[]") return;
        this.sessSig = "[]";
        this.sessions = [];
        this.redrawKeepingFocus(t);
      },
    );
  }

  private async resume(t: Tile, r: SessionRow): Promise<void> {
    try {
      await invoke("session_resume", { surfaceId: t.surface, sessionId: r.id, cwd: r.cwd });
      this.note.textContent = `Resuming ${r.id.slice(0, 8)}…`;
      this.openMenu = "none";
      this.sessAt = 0;
    } catch (e) {
      this.note.textContent = String(e);
    }
    this.drawSessions(t);
  }

  /** Start Claude as a native session (tmux, drawn by xterm.js here)
   *  in this workspace, resuming `r` when given. */
  private async native(t: Tile, r?: SessionRow): Promise<void> {
    if (this.starting) return;
    this.starting = true;
    this.drawSessions(t);
    this.note.textContent = r ? `Resuming ${r.id.slice(0, 8)} natively…` : "Starting a native session…";
    try {
      await invoke<string>("native_session", { workspaceId: t.workspace, cwd: r?.cwd || t.cwd, resume: r?.id ?? null });
      this.note.textContent = r ? `Resumed ${r.id.slice(0, 8)} as a native session` : "Started a native session";
      this.openMenu = "none";
      this.sessAt = 0;
    } catch (e) {
      this.note.textContent = String(e);
    }
    this.starting = false;
    this.drawSessions(t);
  }

  /** Resume `r` as a new chat pane in this workspace, on the profile it ran
   *  on. Refused while a chat already runs it. */
  /** Folders where a chat was refused for running in a sandbox: a bare
   *  shell there resumes in the terminal. */
  private noChat = new Set<string>();

  /** A bare shell's resume as a chat; where chats are refused for a
   *  sandbox, the terminal resume instead, and the shell's buttons say so. */
  private async shellResume(t: Tile, r: SessionRow): Promise<void> {
    const e = await this.chatResume(t, r);
    if (e && /runs in a sandbox/.test(e)) {
      this.noChat.add(t.cwd);
      await this.resume(t, r);
      this.note.textContent = `${this.note.textContent} (chats don't run in a sandbox yet)`;
    }
  }

  private async chatResume(t: Tile, r: SessionRow): Promise<string | null> {
    if (this.starting) return null;
    this.starting = true;
    this.drawSessions(t);
    this.note.textContent = `Resuming ${r.id.slice(0, 8)} as a chat…`;
    try {
      this.want = await invoke<string>("chat_start", { workspaceId: t.workspace, cwd: r.cwd || t.cwd, harness: null, profile: null, model: null, resume: r.id });
      this.note.textContent = `Resumed ${r.id.slice(0, 8)} as a chat`;
      this.takeWant();
      this.openMenu = "none";
      this.sessAt = 0;
    } catch (e) {
      this.note.textContent = String(e);
      this.starting = false;
      this.drawSessions(t);
      return String(e);
    }
    this.starting = false;
    this.drawSessions(t);
    return null;
  }

  /** Hand chat pane `t` over to a terminal in the same pane, running slash
   *  `command` there first when given. A waiting card or a running turn is
   *  asked about first (the command's "confirm: "). */
  private async toTerminal(t: Tile, force: boolean, command?: string): Promise<void> {
    if (this.starting) return;
    this.starting = true;
    this.drawSessions(t);
    this.note.textContent = command ? `Running ${command} in a terminal…` : "Opening the chat in a terminal…";
    try {
      await invoke("chat_to_terminal", { surfaceId: t.surface, cwd: t.cwd, force, command: command ?? null });
      if (command) {
        // The way back: Back to chat reopens the same session as a chat.
        const back = document.createElement("button");
        back.type = "button";
        back.className = "sheet-btn sheet-chat-back";
        back.textContent = "Back to chat";
        back.title = "Reopen this session as a chat, once Claude is idle at its prompt";
        back.addEventListener("click", () => void this.toChat(t));
        this.note.replaceChildren(document.createTextNode(`Running ${command} in a terminal · `), back);
      } else this.note.textContent = "Opened in a terminal";
    } catch (e) {
      const m = String(e);
      if (m.startsWith(CONFIRM)) {
        const go = document.createElement("button");
        go.type = "button";
        go.className = "sheet-btn sheet-chat-handover-go";
        go.textContent = "Open anyway";
        go.addEventListener("click", () => void this.toTerminal(t, true, command));
        // Escape takes the question back: nothing went, the chat stays.
        go.addEventListener("keydown", (e) => {
          if (e.key !== "Escape") return;
          e.preventDefault();
          e.stopPropagation();
          this.note.textContent = "";
          this.bar.querySelector<HTMLButtonElement>(".sheet-chat-handover, .sheet-chat-more")?.focus();
        });
        this.note.replaceChildren(document.createTextNode(m.slice(CONFIRM.length) + " "), go);
        this.starting = false;
        this.drawSessions(t);
        go.focus();
        return;
      }
      this.note.textContent = m;
    }
    this.starting = false;
    this.drawSessions(t);
  }

  /** Reopen terminal pane `t` as a chat in the same pane, at Claude's idle
   *  prompt. */
  private async toChat(t: Tile): Promise<void> {
    if (this.starting) return;
    this.starting = true;
    this.drawSessions(t);
    this.note.textContent = "Reopening as a chat…";
    try {
      await invoke("chat_from_terminal", { surfaceId: t.surface, cwd: t.cwd });
      this.note.textContent = "Reopened as a chat";
    } catch (e) {
      this.note.textContent = String(e);
    }
    this.starting = false;
    this.drawSessions(t);
  }

  /** The More menu's "New local chat": its Ollama models open in place under
   *  it, then the setup they start with. */
  private local: { open: boolean; full: boolean; models: LocalModel[] | null; why: string } = { open: false, full: false, models: null, why: "" };
  private localItems(t: Tile, btn: (d: string, label: string, title: string, run: () => void, opts?: { disabled?: boolean; checked?: boolean }) => HTMLButtonElement): HTMLElement[] {
    const l = this.local;
    // A press here keeps the menu open: it changes what the menu shows.
    const stay = (b: HTMLButtonElement, act: () => void): HTMLButtonElement => {
      b.addEventListener("click", (e) => {
        e.stopImmediatePropagation();
        act();
        this.redrawKeepingFocus(t);
      }, { capture: true });
      return b;
    };
    const head = stay(btn("M2.5 2.5h5v5h-5zM4 1v1.5M6 1v1.5M4 7.5V9M6 7.5V9", "New local chat", "A chat on a model that runs on this Mac, through Ollama", () => {}, { disabled: this.starting }), () => {
      l.open = !l.open;
      if (l.open) void this.readLocal(t);
    });
    head.setAttribute("aria-expanded", String(l.open));
    head.append(mark(l.open ? "M2.5 6.5 5 4l2.5 2.5" : "M2.5 4 5 6.5 7.5 4"));
    if (!l.open) return [head];
    const box = document.createElement("div");
    box.className = "sheet-local";
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", "Ollama models");
    const say = l.why || (!l.models ? "Asking Ollama…" : l.models.length ? "" : "Ollama has no model here that can call tools. Get one with: ollama pull qwen3:8b");
    if (say) {
      const p = document.createElement("p");
      p.className = "sheet-local-say";
      p.textContent = say;
      box.append(p);
    }
    for (const m of l.models ?? []) {
      const size = `${(m.bytes / 1e9).toFixed(1)} GB`;
      const b = btn("M2 2.5h6v4H5L3 8V6.5H2z", m.tag, `New chat on ${m.tag}: it takes at least ${size} of memory while loaded${m.heavy ? ", more than half of this Mac's: other apps may slow down" : ""}`,
        () => void this.chat(t, `${l.full ? "ollama-full:" : "ollama:"}${m.tag}`), { disabled: this.starting });
      const s = document.createElement("span");
      s.className = `sheet-local-size${m.heavy ? " heavy" : ""}`;
      s.textContent = size;
      b.append(s);
      box.append(b);
    }
    if (l.models?.length) {
      box.append(stay(btn("M2 3h6M2 5h6M2 7h6", "Full setup (slower)", "Load your plugins, skills and MCP servers too. Off, the chat gets the file and shell tools only and answers much sooner; your hooks run either way.", () => {}, { checked: l.full }), () => (l.full = !l.full)));
    }
    return [head, box];
  }

  private async readLocal(t: Tile): Promise<void> {
    const l = this.local;
    try {
      l.models = await invoke<LocalModel[]>("ollama_models");
      l.why = "";
    } catch (e) {
      l.models = [];
      l.why = String(e);
    }
    if (this.openMenu === "more" && this.shown?.surface === t.surface) this.redrawKeepingFocus(t);
  }

  /** Start a chat (Claude headless, drawn as a feed here) in this
   *  workspace, on `profile` when given. */
  private async chat(t: Tile, profile: string | null = null): Promise<void> {
    if (this.starting) return;
    this.starting = true;
    this.drawSessions(t);
    this.note.textContent = "Starting a chat…";
    try {
      this.want = await invoke<string>("chat_start", { workspaceId: t.workspace, cwd: t.cwd, harness: null, profile, model: null, resume: null });
      this.note.textContent = "Started a chat";
      this.takeWant();
    } catch (e) {
      this.note.textContent = String(e);
    }
    this.starting = false;
    this.drawSessions(t);
  }

  /** The pane tabs: each Claude with its state dot (and how long it has
   *  waited), each terminal with what it runs. Redrawn only when one of them
   *  changes, so a tab keeps focus across frames. */
  private drawTabs(): void {
    for (const p of this.panes) if (!this.order.includes(p.surface)) this.order.push(p.surface);
    const live = new Set(this.panes.map((p) => p.surface));
    this.order = this.order.filter((s) => live.has(s));
    const panes = [...this.panes].sort((a, b) => this.order.indexOf(a.surface) - this.order.indexOf(b.surface));
    const views = panes.map((p) => ({ p, ...tabView(p) }));
    const activeView = views.find((v) => v.p.surface === this.surface);
    const activeSig = activeView ? `${activeView.p.surface}|${activeView.name}|${activeView.state}` : this.surface;
    const sig = JSON.stringify([this.surface, views.map((v) => [v.p.surface, v.cls, v.name, v.state, v.tip, v.vendor, v.ungated])]);
    if (sig === this.tabSig) {
      this.scrollShown(activeSig);
      this.clip();
      return;
    }
    this.tabSig = sig;
    const focused = (document.activeElement as HTMLElement | null)?.closest?.(".sheet-chat-tab") as HTMLElement | null;
    const keep = focused && this.tabsEl.contains(focused) ? focused.dataset.surface : null;
    this.tabsEl.replaceChildren(
      ...views.map((v) => {
        const on = v.p.surface === this.surface;
        const b = document.createElement("button");
        b.type = "button";
        b.className = `sheet-chat-tab ${v.cls}` + (on ? " on" : "");
        b.dataset.surface = v.p.surface;
        b.setAttribute("role", "tab");
        b.setAttribute("aria-selected", String(on));
        b.tabIndex = on ? 0 : -1;
        b.title = v.tip;
        if (v.cls.startsWith("term")) b.append(mark("M3.5 2.5 6 5 3.5 7.5"));
        else if (v.vendor) b.append(glyphSvg(GLYPH[v.vendor], `sheet-chat-tab-glyph ${v.vendor}`));
        else {
          const dot = document.createElement("i");
          dot.className = "sheet-chat-tab-dot";
          b.append(dot);
        }
        const name = document.createElement("span");
        name.className = "sheet-chat-tab-name";
        name.textContent = v.name;
        b.append(name);
        if (v.ungated) b.append(glyphSvg(UNGATED, "sheet-chat-tab-ungated"));
        if (v.state) {
          const st = document.createElement("span");
          st.className = "sheet-chat-tab-state";
          st.textContent = v.state;
          b.append(st);
        }
        b.addEventListener("click", () => this.onPick(v.p.surface));
        return b;
      }),
    );
    if (keep) this.tabsEl.querySelector<HTMLElement>(`[data-surface="${CSS.escape(keep)}"]`)?.focus();
    this.scrollShown(activeSig);
    if (this.clip()) this.tabsEl.querySelector(".on")?.scrollIntoView({ inline: "nearest", block: "nearest" });
    this.clip();
    requestAnimationFrame(() => {
      this.scrollShown(activeSig);
      if (this.clip()) this.tabsEl.querySelector(".on")?.scrollIntoView({ inline: "nearest", block: "nearest" });
      this.clip();
    });
  }

  /** Many panes scroll rather than crush. The shown tab is brought into view
   *  when it changes or its own status text grows, not on every redraw for
   *  another pane, and only once it exists in a row that is laid out. */
  private scrollShown(sig = this.surface): void {
    if (this.scrolledSig === sig) return;
    const on = this.tabsEl.querySelector(".on");
    if (!on || this.tabsEl.clientWidth === 0) return;
    this.scrolledSig = sig;
    on.scrollIntoView({ inline: "nearest", block: "nearest" });
  }

  /** Arrows move between tabs, Home and End to the ends; Return or Space opens one. */
  private tabKey(e: KeyboardEvent): void {
    const tabs = [...this.tabsEl.querySelectorAll<HTMLButtonElement>(".sheet-chat-tab")];
    const i = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    const to = e.key === "ArrowRight" ? (i + 1) % tabs.length : e.key === "ArrowLeft" ? (i - 1 + tabs.length) % tabs.length
      : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : -1;
    if (to < 0) return;
    e.preventDefault();
    e.stopPropagation();
    tabs[i].tabIndex = -1;
    tabs[to].tabIndex = 0;
    tabs[to].focus();
    tabs[to].scrollIntoView({ inline: "nearest", block: "nearest" });
  }

  /** Fade the edge the row runs past and show a clickable chevron so hidden
   *  sibling tabs remain discoverable at narrow widths. Returns true when a
   *  chevron's visibility changed (narrowing or widening the scroll box). */
  private clip(): boolean {
    const el = this.tabsEl;
    const left = el.scrollLeft > 1;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 1;
    el.classList.toggle("clip-l", left);
    el.classList.toggle("clip-r", right);
    const changed = this.tabsPrev.hidden !== !left || this.tabsNext.hidden !== !right;
    this.tabsPrev.hidden = !left;
    this.tabsNext.hidden = !right;
    return changed;
  }

  /** Keyboard handling shared by the History, More, and Family popovers
   *  (Escape is handled on this.bar so it also closes a popover while focus sits on its trigger). */
  private bindMenuKeys(menu: HTMLElement, triggerSelector: string, t: Tile): void {
    // Keep focus inside this.bar on any mousedown in the menu (matching Sheet.groupMenu),
    // because macOS WebKit blurs buttons on press and would otherwise let Escape bubble to main.ts.
    menu.addEventListener("mousedown", (e) => e.preventDefault());
    menu.addEventListener("keydown", (e) => {
      const its = [...menu.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
      const i = its.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === "Tab") {
        // Restore focus to the trigger before default Tab traversal runs so focus
        // advances cleanly from the toolbar instead of resetting to document.body.
        this.openMenu = "none";
        this.drawSessions(t);
        this.bar.querySelector<HTMLButtonElement>(triggerSelector)?.focus();
      } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && its.length) {
        e.preventDefault();
        its[(i + (e.key === "ArrowDown" ? 1 : -1) + its.length) % its.length].focus();
      } else if ((e.key === "Home" || e.key === "End") && its.length) {
        e.preventDefault();
        its[e.key === "Home" ? 0 : its.length - 1].focus();
      }
    });
  }

  /** Roving tabindex fallback for the right-side toolbar when native focusgroup is unavailable. */
  private bindToolbarKeys(group: HTMLElement): void {
    if ("focusGroup" in HTMLElement.prototype) return;
    const btns = () => [...group.querySelectorAll<HTMLButtonElement>("button:not([hidden]):not(:disabled)")];
    const items = btns();
    items.forEach((b, i) => (b.tabIndex = i === 0 ? 0 : -1));
    group.addEventListener("focusin", (e) => {
      const target = (e.target as HTMLElement | null)?.closest?.("button") as HTMLButtonElement | null;
      const cur = btns();
      if (!target || !cur.includes(target)) return;
      cur.forEach((b) => (b.tabIndex = b === target ? 0 : -1));
    });
    group.addEventListener("keydown", (e) => {
      const cur = btns();
      const i = cur.indexOf(document.activeElement as HTMLButtonElement);
      if (i < 0 || !cur.length) return;
      const rtl = getComputedStyle(group).direction === "rtl";
      const step = e.key === "ArrowRight" ? (rtl ? -1 : 1) : e.key === "ArrowLeft" ? (rtl ? 1 : -1) : 0;
      const to = step ? (i + step + cur.length) % cur.length : e.key === "Home" ? 0 : e.key === "End" ? cur.length - 1 : -1;
      if (to < 0) return;
      e.preventDefault();
      e.stopPropagation();
      cur.forEach((b, idx) => (b.tabIndex = idx === to ? 0 : -1));
      cur[to].focus();
    });
  }

  /** Draw the compact Family switcher button before the tabs when the workspace belongs to a plan family. */
  private drawKinButton(t: Tile): void {
    if (!this.kin) {
      this.kinWrap.hidden = true;
      this.kinWrap.replaceChildren();
      return;
    }
    const { fam } = this.kin;
    this.kinWrap.hidden = false;
    const hadFocus = this.kinWrap.contains(document.activeElement);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "sheet-btn sheet-kin-btn";
    btn.setAttribute("aria-haspopup", "menu");
    btn.setAttribute("aria-expanded", String(this.openMenu === "kin"));
    btn.title = `Family: ${fam.parent} · ${fam.done}/${fam.total} done`;
    btn.setAttribute("aria-label", `${btn.title}. Switch workspace`);
    // Parent node connected down to two child nodes.
    btn.append(mark("M3.8 1.4h2.4v2H3.8zM5 3.4v2M2.4 5.4h5.2M2.4 5.4v1.4M7.6 5.4v1.4M1.3 6.8h2.2v1.8H1.3zM6.5 6.8h2.2v1.8H6.5z"));
    if (this.tier === "wide") {
      const lbl = document.createElement("span");
      lbl.className = "sheet-kin-btn-t";
      lbl.textContent = `${fam.parent} · ${fam.done}/${fam.total}`;
      btn.append(lbl);
    } else if (this.tier === "medium") {
      const lbl = document.createElement("span");
      lbl.className = "sheet-kin-btn-t";
      lbl.textContent = `${fam.done}/${fam.total}`;
      btn.append(lbl);
    }
    btn.append(mark("M2.5 4 5 6.5 7.5 4"));
    const openKin = () => {
      this.openMenu = this.openMenu === "kin" ? "none" : "kin";
      this.drawSessions(t);
      (this.openMenu === "kin" && this.bar.querySelector<HTMLButtonElement>(".sheet-kin-menu button:not(:disabled)") ||
        this.bar.querySelector<HTMLButtonElement>(".sheet-kin-btn"))?.focus();
    };
    btn.addEventListener("click", openKin);
    btn.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowDown") return;
      e.preventDefault();
      if (this.openMenu !== "kin") openKin();
      else this.bar.querySelector<HTMLButtonElement>(".sheet-kin-menu button:not(:disabled)")?.focus();
    });
    this.kinWrap.replaceChildren(btn);
    if (hadFocus && this.openMenu !== "kin") btn.focus();
  }

  /** One-row pane toolbar: swatch, optional family switcher, pane tabs on the
   *  left; primary tools, History, side column, and overflow menu on the right. */
  private drawSessions(t: Tile): void {
    const inShell = !t.agent || t.state === "ended";
    // A bare shell's resume opens what new sessions open as, except where a
    // chat was refused for a sandbox (no tile field says so before).
    const shellChat = inShell && newView === "chat" && !this.noChat.has(t.cwd);
    const rows = this.sessions;
    const name = (r: SessionRow) => `${r.label || r.id.slice(0, 8)} · ${ageOf(r.updated)}`;
    const wide = this.tier === "wide";
    const narrow = this.tier === "narrow";
    this.bar.hidden = false;
    this.bar.dataset.tier = this.tier;
    this.drawKinButton(t);

    const tools: HTMLElement[] = [];
    const overflowPane: HTMLButtonElement[] = [];
    const overflowNew: HTMLElement[] = [];
    const overflowWs: HTMLButtonElement[] = [];

    const menuBtn = (
      iconD: string,
      label: string,
      title: string,
      run: () => void,
      opts: { disabled?: boolean; checked?: boolean } = {},
    ): HTMLButtonElement => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "sheet-chat-more-item";
      if (opts.checked !== undefined) {
        b.setAttribute("role", "menuitemcheckbox");
        b.setAttribute("aria-checked", String(opts.checked));
      } else {
        b.setAttribute("role", "menuitem");
      }
      b.title = title;
      b.disabled = !!opts.disabled;
      const lbl = document.createElement("span");
      lbl.className = "sheet-chat-more-lbl";
      lbl.textContent = label;
      b.append(mark(iconD), lbl);
      if (opts.checked) {
        const chk = mark("M2 5.5 4.2 7.5 8 3");
        chk.classList.add("sheet-chat-more-chk");
        b.append(chk);
      }
      b.addEventListener("click", () => {
        this.openMenu = "none";
        this.drawSessions(t);
        run();
      });
      return b;
    };

    // Bare shell primary action: Resume Claude / Resume as chat.
    const items: HTMLButtonElement[] = [];
    const item = (label: string, title: string, run: () => void, off = false) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "sheet-chat-sess act";
      b.setAttribute("role", "menuitem");
      b.textContent = label;
      b.title = title;
      b.disabled = off;
      b.addEventListener("click", run);
      items.push(b);
    };
    if (inShell && rows.length) {
      const go = document.createElement("button");
      go.type = "button";
      go.className = "sheet-btn primary sheet-chat-resume";
      go.textContent = narrow ? "Resume" : shellChat ? "Resume as chat" : "Resume Claude";
      go.title = shellChat ? `Resume ${name(rows[0])} as a new chat pane` : `claude --resume ${rows[0].id} (${name(rows[0])})`;
      go.addEventListener("click", () => void (shellChat ? this.shellResume(t, rows[0]) : this.resume(t, rows[0])));
      tools.push(go);
      if (shellChat) {
        item(`Resume in this terminal · ${name(rows[0])}`, `claude --resume ${rows[0].id}, typed into this shell`,
          () => void this.resume(t, rows[0]), this.starting);
      }
      item(`Resume natively · ${name(rows[0])}`, `claude --resume ${rows[0].id}, in a tmux session: a real terminal here`,
        () => void this.native(t, rows[0]), this.starting);
    }

    // Pane view controls: Split terminal toggle (chat) or Switch to chat (terminal Claude).
    const termOn = t.view === "chat" && this.term.termShown();
    if (t.view === "chat") {
      if (!narrow) {
        const tty = document.createElement("button");
        tty.type = "button";
        tty.className = "sheet-btn sheet-chat-tty" + (termOn ? " on" : "");
        tty.setAttribute("aria-pressed", String(termOn));
        tty.title = termOn ? "Hide the chat's shell (it keeps running)" : "Open the chat's shell under it (⌘J): its commands run here";
        tty.append(mark("M2 3l2.5 2L2 7M5.5 7.5H8"), document.createTextNode("Split terminal"));
        tty.addEventListener("click", () => {
          this.splitTerm(t);
          this.bar.querySelector<HTMLButtonElement>(".sheet-chat-tty, .sheet-chat-more")?.focus();
        });
        tools.push(tty);
      } else {
        overflowPane.push(
          menuBtn(
            "M2 3l2.5 2L2 7M5.5 7.5H8",
            "Split terminal",
            termOn ? "Hide the chat's shell (it keeps running)" : "Open the chat's shell under it (⌘J): its commands run here",
            () => {
              this.splitTerm(t);
              this.bar.querySelector<HTMLButtonElement>(".sheet-chat-more")?.focus();
            },
            { checked: termOn },
          ),
        );
      }
      // A chat that did not come up (its relay late, or the view stuck on
      // the pane's terminal): show it again from scratch, as a chat.
      overflowPane.push(
        menuBtn(
          "M8 5a3 3 0 1 1-1-2.2M8 1.5V3.5H6",
          "Reload chat",
          "Show this chat again from its relay: for a chat that did not come up",
          () => this.reloadChat(t),
        ),
        menuBtn(
          "M1 7.5q1-1.4 2-.2t2 .2 2-.2 2 .2M5 5.5V1.5L2.6 5.5zM6 5.5h1.8L6 2.8z",
          "Quiet sea",
          quietSea() ? "Back to the sea across the status row while Claude works" : "Show one small scene beside the word while Claude works, not the sea across the row (every chat)",
          () => {
            setQuietSea(!quietSea());
            this.drawSessions(t);
            this.bar.querySelector<HTMLButtonElement>(".sheet-chat-more")?.focus();
          },
          { checked: quietSea() },
        ),
      );
      if (wide) {
        const hand = document.createElement("button");
        hand.type = "button";
        hand.className = "sheet-btn sheet-chat-handover";
        hand.title = "Open this chat as a terminal, in the same pane: Claude's own screen, the same session";
        hand.append(mark("M2 2.5h6v5H2zM3.5 4.5l1 1-1 1"), document.createTextNode("Switch to terminal"));
        hand.disabled = this.starting;
        hand.addEventListener("click", () => void this.toTerminal(t, false));
        tools.push(hand);
      } else {
        overflowPane.push(
          menuBtn(
            "M2 2.5h6v5H2zM3.5 4.5l1 1-1 1",
            "Switch to terminal",
            "Open this chat as a terminal, in the same pane: Claude's own screen, the same session",
            () => void this.toTerminal(t, false),
            { disabled: this.starting },
          ),
        );
      }
    } else if (!inShell && /^claude$/i.test(t.agent ?? "")) {
      const tip = t.state === "idle" ? "Reopen this session as a chat, in the same pane" : "Reopen as a chat once Claude is idle at its prompt";
      const off = this.starting || t.state === "working";
      if (!narrow) {
        const back = document.createElement("button");
        back.type = "button";
        back.className = "sheet-btn sheet-chat-reopen";
        back.title = tip;
        back.append(mark("M2 2.5h6v4H5L3 8V6.5H2z"), document.createTextNode("Switch to chat"));
        back.disabled = off;
        back.addEventListener("click", () => void this.toChat(t));
        tools.push(back);
      } else {
        overflowPane.push(menuBtn("M2 2.5h6v4H5L3 8V6.5H2z", "Switch to chat", tip, () => void this.toChat(t), { disabled: off }));
      }
    }

    // Sharing starts here; the pane shows its chip only while it is shared.
    const share = shareItem(t.surface);
    if (share) overflowPane.push(menuBtn("M6.9 3.2a1.9 1.9 0 1 1-3.8 0 1.9 1.9 0 0 1 3.8 0zM1.5 9.2q.6-3 3.5-3t3.5 3", share.label, share.title, () => openShare(t.surface, () => this.bar.querySelector<HTMLElement>(".sheet-chat-more")), { disabled: share.disabled }));

    // History button: always directly reachable on the toolbar.
    const hist = document.createElement("button");
    hist.type = "button";
    hist.className = "sheet-btn sheet-chat-hist";
    hist.setAttribute("aria-haspopup", "menu");
    hist.setAttribute("aria-expanded", String(this.openMenu === "history"));
    hist.append(document.createTextNode(rows.length ? `History (${rows.length})` : "History"), mark("M2.5 4 5 6.5 7.5 4"));
    hist.title = rows.length ? "This workspace's Claude conversations: resume one in the shown pane" : "No stored conversations in this workspace yet";
    hist.disabled = !rows.length && !items.length;
    const toggleHist = () => {
      if (this.openMenu !== "history") {
        const before = newView;
        void readView().then(() => {
          if (this.openMenu === "history" && newView !== before) this.redrawKeepingFocus(t);
        });
      }
      this.openMenu = this.openMenu === "history" ? "none" : "history";
      this.drawSessions(t);
      (this.openMenu === "history" && this.bar.querySelector<HTMLButtonElement>(".sheet-chat-sess-list button:not(:disabled)") ||
        this.bar.querySelector<HTMLButtonElement>(".sheet-chat-hist"))?.focus();
    };
    hist.addEventListener("click", toggleHist);
    hist.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowDown" || hist.disabled) return;
      e.preventDefault();
      if (this.openMenu !== "history") toggleHist();
      else this.bar.querySelector<HTMLButtonElement>(".sheet-chat-sess-list button:not(:disabled)")?.focus();
    });
    tools.push(hist);

    // Secondary creation and workspace tools stay labeled inside the overflow menu
    // across all widths so the toolbar stays calm and consistent.
    overflowNew.push(
      menuBtn("M2 2.5h6v4H5L3 8V6.5H2z", "New chat", "New chat: Claude as a conversation, with a composer", () => void this.chat(t), { disabled: this.starting }),
      ...this.localItems(t, menuBtn),
      menuBtn("M5 2v6M2 5h6", "New terminal", "New native session: Claude in tmux, a real terminal here", () => void this.native(t), { disabled: this.starting }),
    );
    overflowWs.push(
      menuBtn("M2 7.5 7 2.5 8.5 4 3.5 9H2z", "Rename workspace…", "Rename this workspace (stays sticky across branches and plans)",
        () => void promptRenameWorkspace(t.workspace, t.workspace_title || "")),
      menuBtn("M3.5 2.5 1 5l2.5 2.5M6.5 2.5 9 5 6.5 7.5", "Open worktree in VS Code", "Open this worktree in VS Code",
        () => void openInVSCode(this.shown?.cwd ?? "", (m) => (this.note.textContent = m))),
    );
    const sep = document.createElement("span");
    sep.className = "sheet-chat-sep";
    sep.setAttribute("role", "separator");
    sep.setAttribute("aria-orientation", "vertical");
    tools.push(sep);
    if (this.extra) {
      tools.push(this.extra.wake);
      if (!this.extra.lookout.hidden) {
        const lk = this.extra.lookout;
        overflowWs.push(menuBtn("M2 2.5h6v5H2zM3.5 5h3", lk.textContent || "Show in Lookout", lk.title, () => lk.click()));
      }
      if (!this.extra.away.hidden) {
        const aw = this.extra.away;
        overflowWs.push(menuBtn("M3 7 7 3M4 3h3v3", aw.title || "Open elsewhere", aw.title, () => aw.click()));
      }
    }
    // Overflow trigger button (trailing item in toolbar).
    const more = document.createElement("button");
    more.type = "button";
    more.className = "sheet-btn icon sheet-chat-more" + (narrow && termOn ? " has-active" : "");
    more.setAttribute("aria-haspopup", "menu");
    more.setAttribute("aria-expanded", String(this.openMenu === "more"));
    more.title = narrow && termOn ? "More pane actions (terminal is open)" : "More pane actions";
    more.setAttribute("aria-label", more.title);
    more.append(mark("M2.2 5h.1M5 5h.1M7.8 5h.1"));
    const toggleMore = () => {
      this.openMenu = this.openMenu === "more" ? "none" : "more";
      this.drawSessions(t);
      (this.openMenu === "more" && this.bar.querySelector<HTMLButtonElement>(".sheet-chat-more-menu button:not(:disabled)") ||
        this.bar.querySelector<HTMLButtonElement>(".sheet-chat-more"))?.focus();
    };
    more.addEventListener("click", toggleMore);
    more.addEventListener("keydown", (e) => {
      if (e.key !== "ArrowDown") return;
      e.preventDefault();
      if (this.openMenu !== "more") toggleMore();
      else this.bar.querySelector<HTMLButtonElement>(".sheet-chat-more-menu button:not(:disabled)")?.focus();
    });
    tools.push(more);

    const group = document.createElement("div");
    group.className = "sheet-chat-tools";
    group.setAttribute("role", "toolbar");
    group.setAttribute("aria-label", "Pane tools");
    group.setAttribute("focusgroup", "toolbar wrap");
    group.append(...tools);
    this.bindToolbarKeys(group);

    const parts: HTMLElement[] = [];
    if (this.extra) parts.push(this.extra.say);
    parts.push(group);

    // History popover.
    if (this.openMenu === "history" && !hist.disabled) {
      const list = document.createElement("div");
      list.className = "sheet-chat-sess-list";
      list.setAttribute("role", "menu");
      list.setAttribute("aria-label", "Conversation history");
      list.append(menuHead(`${t.workspace_title || t.workspace} · conversations`), ...items);
      const busy = !inShell && t.state === "working";
      const asChat = t.view === "chat";
      const own = asChat ? this.term.chatSession() : "";
      const mine = (r: SessionRow): boolean => (asChat && own ? r.id === own : r.active);
      for (const r of rows) {
        const row = document.createElement("div");
        row.className = "sheet-chat-sess-row";
        const b = document.createElement("button");
        b.type = "button";
        b.className = "sheet-chat-sess" + (mine(r) ? " active" : "");
        b.setAttribute("role", "menuitem");
        b.textContent = (mine(r) ? "● " : "") + name(r);
        if (asChat) {
          b.title = mine(r) ? "This chat runs it" : `Resume as a new chat\n${r.id}\n${r.cwd}`;
          b.disabled = mine(r) || this.starting;
          b.addEventListener("click", () => void this.chatResume(t, r));
        } else if (shellChat) {
          b.title = `Resume as a new chat\n${r.id}\n${r.cwd}`;
          b.disabled = this.starting;
          b.addEventListener("click", () => void this.shellResume(t, r));
        } else {
          b.title = busy ? "Claude is mid-turn in this pane: resume another when it is idle" : `${r.id}\n${r.cwd}`;
          b.disabled = busy;
          b.addEventListener("click", () => void this.resume(t, r));
        }
        const alt = document.createElement("button");
        alt.type = "button";
        alt.className = "sheet-chat-sess alt";
        alt.setAttribute("role", "menuitem");
        // Says what it does: resume this session, opened as a chat or a terminal.
        alt.textContent = asChat ? "Open as terminal" : shellChat ? "Resume in this shell" : "Open as chat";
        alt.title = asChat ? `Resume ${r.id.slice(0, 8)} as a new terminal (tmux) session` : shellChat ? `claude --resume ${r.id.slice(0, 8)}, typed into this shell` : `Resume ${r.id.slice(0, 8)} as a new chat pane`;
        alt.setAttribute("aria-label", `${name(r)}: ${alt.title}`);
        const here = mine(r) && (asChat || !inShell);
        if (here) alt.title = asChat ? "This chat runs it" : "This terminal runs it: Switch to chat moves it";
        alt.disabled = here || this.starting;
        // The row this pane already runs has nowhere to open: no ghost button.
        alt.hidden = here;
        alt.addEventListener("click", () => void (asChat ? this.native(t, r) : shellChat ? this.resume(t, r) : this.chatResume(t, r)));
        row.append(b, alt);
        list.append(row);
      }
      this.bindMenuKeys(list, ".sheet-chat-hist", t);
      parts.push(list);
    }

    // Overflow popover.
    if (this.openMenu === "more") {
      const menu = document.createElement("div");
      menu.className = "sheet-chat-more-menu";
      menu.setAttribute("role", "menu");
      menu.setAttribute("aria-label", "More pane actions");
      menu.append(menuHead(t.workspace_title || t.workspace));
      const groups = [overflowPane, overflowNew, overflowWs].filter((g) => g.length > 0);
      groups.forEach((g, idx) => {
        if (idx > 0) {
          const hr = document.createElement("hr");
          hr.setAttribute("aria-hidden", "true");
          menu.append(hr);
        }
        menu.append(...g);
      });
      this.bindMenuKeys(menu, ".sheet-chat-more", t);
      parts.push(menu);
    }

    // Family switcher popover.
    if (this.openMenu === "kin" && this.kin) {
      const { fam, member } = this.kin;
      const menu = document.createElement("div");
      menu.className = "sheet-kin-menu";
      menu.setAttribute("role", "menu");
      menu.setAttribute("aria-label", `Plan family ${fam.parent}`);
      const head = document.createElement("div");
      head.className = "sheet-kin-menu-h";
      head.textContent = `Family · ${fam.parent} · ${fam.done}/${fam.total} done`;
      menu.append(head);
      for (const m of fam.members) {
        const here = m === member || m.slug === member.slug;
        const b = document.createElement("button");
        b.type = "button";
        b.className = `sheet-kin-menu-item${here ? " here" : ""}${m.phase === "done" ? " done" : ""}`;
        b.setAttribute("role", "menuitem");
        const st = memberState(fam, m);
        const nm = document.createElement("span");
        nm.className = "sheet-kin-menu-name";
        nm.textContent = (here ? "● " : "") + (m.role === "parent" ? `${m.slug} (parent)` : m.slug);
        const sub = document.createElement("span");
        sub.className = "sheet-kin-menu-st";
        sub.textContent = st;
        b.append(nm, sub);
        b.title = m.ws ? `${m.slug} · ${st}` : `${m.slug} has no open workspace`;
        b.disabled = !m.ws || here;
        if (here) b.setAttribute("aria-current", "true");
        b.addEventListener("click", () => {
          if (!m.ws) return;
          this.openMenu = "none";
          this.drawSessions(t);
          this.onKinPick(m.ws);
        });
        menu.append(b);
      }
      this.bindMenuKeys(menu, ".sheet-kin-btn", t);
      parts.push(menu);
    }

    // Keep wsEl, kinWrap, and tabsWrap attached so a focused tab never loses focus or scroll.
    if (this.tabsWrap.parentElement !== this.bar) this.bar.prepend(this.wsEl, this.kinWrap, this.tabsWrap);
    while (this.tabsWrap.nextSibling) this.tabsWrap.nextSibling.remove();
    this.bar.append(...parts);
    // The open menu points at what opened it.
    const open = this.openMenu === "history" ? [".sheet-chat-sess-list", ".sheet-chat-hist"]
      : this.openMenu === "more" ? [".sheet-chat-more-menu", ".sheet-chat-more"]
        : this.openMenu === "kin" ? [".sheet-kin-menu", ".sheet-kin-btn"] : null;
    const menuEl = open && this.bar.querySelector<HTMLElement>(open[0]);
    if (open && menuEl) pointNub(menuEl, this.bar.querySelector<HTMLElement>(open[1]));
    this.drawTabs();
  }

  /** Show `t`, with a tab for each of `panes`, the workspace's live panes. */
  /** Show the chat just started if its pane came before chat_start's
   *  answer did; else the frame that brings it shows it (show()). */
  private takeWant(): void {
    if (!this.want || !this.panes.some((p) => p.surface === this.want)) return;
    const s = this.want;
    this.want = "";
    if (s !== this.surface) this.onPick(s);
  }

  show(t: Tile, panes: Tile[] = [t]): void {
    // A chat this sheet just started takes the shown pane's place once its
    // tab exists.
    if (this.want && panes.some((p) => p.surface === this.want) && t.surface !== this.want) {
      const s = this.want;
      this.want = "";
      this.onPick(s);
      return;
    }
    if (t.surface === this.want) this.want = "";
    const switched = t.surface !== this.surface;
    if (switched && this.openMenu !== "none") this.openMenu = "none";
    this.shown = t;
    this.surface = t.surface;
    this.panes = panes.some((p) => p.surface === t.surface) ? panes : [t, ...panes];
    // The pane itself first: a toolbar that fails to draw must not leave a
    // chat pane showing its terminal (or a terminal its last chat).
    this.term.show(t.surface, t.view === "chat" ? { cwd: t.cwd } : undefined);
    this.term.wsColor(hexOf([t, ...this.panes].find((p) => p.color)?.color));
    // A held command needs you here too: the cursor and the cat say so.
    this.term.agentState(t.agent && needsPerson(t) ? "needs_input" : t.state, t.since);
    // The row carries the tabs and tools: draw it now, sessions fill in when they load.
    const w = this.el.clientWidth;
    const tier = tierOf(w, this.tier, !this.tierReady);
    if (w > 0) this.tierReady = true;
    const tierChanged = tier !== this.tier;
    if (tierChanged) this.tier = tier;
    const barKey = `${t.surface}|${t.view ?? ""}|${t.view === "chat" ? "" : t.state === "working" ? "w" : !t.agent || t.state === "ended" ? "s" : "a"}`;
    const modeChanged = barKey !== this.barKey;
    if (modeChanged) this.barKey = barKey;
    if (this.bar.hidden || tierChanged || modeChanged) this.redrawKeepingFocus(t);
    else this.drawTabs();
    // The workspace's swatch leads the row, whatever redrew the rest of it.
    this.wsEl.title = `You are in ${t.workspace_title || t.label}`;
    this.drawPlain(t);
    this.loadSessions(t);
    // The workspace, then what Claude says the conversation is about.
    const base = t.workspace_title || t.label;
    this.bar.title = t.topic ? `${base} · ${t.topic}` : base;
    const text = t.lines.join("\n");
    if (text === this.last) return;
    this.last = text;
    const b = this.body;
    const atEnd = b.scrollHeight - b.scrollTop - b.clientHeight < 24;
    b.replaceChildren(
      ...reflow(t.lines.slice(-80)).map((x) => {
        const ln = document.createElement("div");
        ln.className = "ln";
        ln.style.paddingLeft = `${x.start}ch`;
        ln.style.textIndent = `-${x.hang}ch`;
        ln.textContent = x.text || " ";
        return ln;
      }),
    );
    if (atEnd) requestAnimationFrame(() => (b.scrollTop = b.scrollHeight));
  }
}

/** views.rs NowPage: a page a workspace has open now. */
export type NowPage = { ws: string; kind: string; path: string; label: string; state: string; waiting: boolean; since: number; root: string };

/** One tab on the sheet's page side: the Wake, a page, or a file shown here. */
type Tab = {
  key: string;
  kind: string;
  label: string;
  state: string;
  waiting: boolean;
  /** From the workspace's open pages, rather than opened by hand. */
  now: boolean;
  /** Made on first show and kept, so a swap is instant and keeps its scroll. */
  el: HTMLElement | null;
  page?: Page;
  shown?: Shown;
  /** A local web page's URL, framed as it is (openWeb). */
  web?: string;
  /** An element the app draws (chat_phase.ts's phase surfaces), shown as it is. */
  own?: HTMLElement;
  /** The frame's sandbox when the opener sets one (a chat visual: scripts only). */
  sandbox?: string;
  /** Where the side column's icon sends it (panelinks.ts openElsewhere). */
  away?: Away | null;
  /** Where its page says it is (inject/nav.js), and how far down to go once it loads. */
  at?: string;
  want?: { path: string; y?: number };
};

/** How long a seamux page stays loaded unseen in the side column: each keeps
 *  its own scripts, streams and memory, so one left behind is let go and
 *  loaded again, at the same place, when it is picked. */
const UNLOAD_AFTER = 10 * 60_000;

/** A place Back returns to: a tab of a workspace, kept whole so a closed one reopens. */
type Place = Stop & { ws: string; place: { workspace?: string; dir?: string }; tab: Tab };

/** Whether the Dock shows the Wake beside the terminal when no page is up.
 *  Off by default, so the terminal gets the width; ⌘E (or the header's Wake
 *  button) opens it, and the choice is remembered on this machine. */
const WAKE_OPEN_KEY = "seamux.dock.wakeOpen";
function wakeOpenPref(): boolean {
  try {
    return localStorage.getItem(WAKE_OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

/** The Dock's columns: a workspace's live terminal, and beside it its
 *  Wake and open pages. There is one, the Dock's: no page opens over the
 *  stage, so a link in a pane always lands beside that pane.
 *  The page side has tabs, grouped by kind: the workspace's Wake, then one
 *  chip each for its plan, reviews, asks, and anything else opened
 *  here; a chip holding several lists them. ⌘E shows the Wake and goes
 *  back; ⌘⇧P, ⌘⇧L, ⌘⇧A and ⌘⇧O jump to a group (again: its next tab);
 *  ⌃Tab and ⌃⇧Tab step through every tab; ⌘[ and ⌘] go back and forward
 *  through what it showed, links followed in a page included; ⌘⇧E goes
 *  from the column to a full-screen Wake, to the column hidden, and round. */
export class Sheet {
  el = document.createElement("div");
  private card = document.createElement("div");
  private body = document.createElement("div");
  private pageEl = document.createElement("div");
  private divider = document.createElement("div");
  private chat = new Chat();
  private say = document.createElement("span");
  private page: Page | null = null;
  /** Where the shown tab goes elsewhere, and the icon that sends it there. */
  private away: Away | null = null;
  private awayBtn = document.createElement("button");
  private lookoutBtn = document.createElement("button");
  private tiles: Tile[] = [];
  /** The pane picked in the chat's tabs; "" is the default (an agent's). */
  private picked = "";
  /** The page's workspace and directory, for the chat beside it. */
  private place: { workspace?: string; dir?: string } = {};
  private tabsEl = document.createElement("div");
  private stack = document.createElement("div");
  private tabs: Tab[] = [];
  private active = "";
  /** When each page was last hidden, and how far down it was scrolled (letGoLater). */
  private hidAt = new WeakMap<HTMLElement, number>();
  private ys = new WeakMap<HTMLElement, number>();
  /** The directory the Wake tab was last pointed at. */
  private wakeDir = "";
  /** The page roots the Wake was last shown with (pageRoots). */
  private wakeRoots: string[] = [];
  /** The tab before the Wake, for ⌘E to go back to. */
  private back = "";
  /** Each group's tab last shown: its chip stands for it, and its key goes back to it. */
  private lastIn = new Map<GroupId, string>();
  /** A group's list of its tabs, open under its chip. */
  private groupMenu = document.createElement("div");
  /** A pointer went down in the group list and is not yet up. */
  private pressedIn = false;
  /** What opened the list, for Escape to give focus back to. */
  private menuFrom: HTMLElement | null = null;
  /** The list last closed, and when: a click on its own count closes it by
   *  taking focus first, and must not open it again straight after. */
  private menuShut = { group: "", at: 0 };
  /** The strip's own word after a key that found nothing (flash). */
  private noteEl = document.createElement("span");
  /** The list is being redrawn: the item that had focus goes, and that is no leaving. */
  private refilling = false;
  /** Each group's tabs as its chip was last drawn, for an open list to follow a redraw. */
  private groupTabs = new Map<string, Tab[]>();
  /** The tab shown when the strip was last drawn (drawTabs's focus). */
  private drawnActive = "";
  private sayTimer = 0;
  /** The active tab was picked by the person (a click, a key, a page they
   *  opened), not by the sheet itself: a new page never comes forward over it. */
  private byHand = false;
  /** The Dock's Wake beside the terminal: shown, or folded away (wakeOpenPref). */
  private wakeOpen = wakeOpenPref();
  private wakeBtn = document.createElement("button");
  /** The Dock's side column hidden by hand while a page is up (the Wake's
   *  own open state is wakeOpen). Cleared by a new page or another workspace. */
  private pageHidden = false;
  private pages: NowPage[] = [];
  /** Every page seen so far, as ws + path: a page not in it just opened. */
  private seen = new Set<string>();
  private seeded = false;
  private wake: Wake | null = null;
  /** What it showed, for Back and Forward; another workspace picked on the
   *  board starts it afresh, a link into one does not. */
  private nav = new NavStack<Place>();
  private navbar = new NavBar((by) => this.travel(by));
  /** Moving through it, or on the way to a place: nothing is recorded. */
  private moving = false;
  /** The page side over the board and the terminal, the Wake first. */
  private full = false;
  private fullBtn = document.createElement("button");
  /** Before full screen: the tab shown, and whether the terminal had the keys. */
  private fullFrom = { key: "", keys: false };
  /** Plan families, for the strip that gets from a parent to its children. */
  private families: FamilyBrief[] = [];
  private kin = document.createElement("div");
  /** The workspace changed here (a family chip): the Dock view follows. */
  onPlace: (ws: string) => void = () => {};

  constructor() {
    this.el.className = "sheet";
    this.kin.className = "sheet-kin";
    this.kin.hidden = true;
    this.card.className = "sheet-card";
    const swept = () => this.card.classList.remove("ws-sweep");
    this.card.addEventListener("animationend", swept);
    this.card.addEventListener("animationcancel", swept);
    this.say.className = "sheet-say";
    // The Dock folds the Wake away until asked: this brings it back.
    this.wakeBtn.type = "button";
    this.wakeBtn.className = "sheet-btn sheet-wake-btn";
    this.wakeBtn.title = "Show or hide the side column beside the terminal";
    // An icon (a column beside a pane): what it shows or hides is in its tooltip.
    this.wakeBtn.classList.add("icon");
    this.wakeBtn.append(mark("M1.5 2h7v6h-7zM5.5 2v6"));
    this.wakeBtn.hidden = true;
    this.wakeBtn.addEventListener("click", () => this.toggleSide());
    // No header row of its own: its tools join the terminal's tab row, as
    // icons so the row stays short: VS Code (the chat's own), the side
    // column, and open elsewhere (the page beside its terminal).
    // Open elsewhere: its tooltip names where (drawAway).
    const toAway = this.awayBtn;
    toAway.type = "button";
    toAway.className = "sheet-btn icon sheet-away";
    toAway.append(mark("M3 7 7 3M4 3h3v3"));
    toAway.addEventListener("click", () => void this.elsewhere());
    // A review beside the work moves to its other home, the Lookout tab.
    const inLookout = this.lookoutBtn;
    inLookout.type = "button";
    inLookout.className = "sheet-btn quiet sheet-in-lookout";
    inLookout.textContent = "Show in Lookout";
    inLookout.title = "Show this review in the Lookout tab";
    inLookout.hidden = true;
    inLookout.addEventListener("click", () => {
      const id = this.page?.path.startsWith("/review/") ? this.page.path.slice("/review/".length).split(/[?#]/)[0] : "";
      if (id) window.dispatchEvent(new CustomEvent("seamux:review-in-lookout", { detail: { id } }));
    });
    this.chat.adopt({ say: this.say, wake: this.wakeBtn, lookout: inLookout, away: toAway });
    this.chat.onKinPick = (ws) => {
      this.enter({ workspace: ws });
      this.onPlace(ws);
    };
    this.body.className = "sheet-body";
    this.pageEl.className = "sheet-page";
    this.tabsEl.className = "sheet-tabs";
    this.tabsEl.setAttribute("role", "tablist");
    this.stack.className = "sheet-stack";
    this.groupMenu.className = "sheet-tabmenu";
    this.groupMenu.setAttribute("role", "menu");
    this.groupMenu.hidden = true;
    this.groupMenu.addEventListener("click", (e) => e.stopPropagation());
    // A press in the list keeps focus where it is. WebKit (the app) does not
    // focus a button it clicks, so the press would move focus out of the
    // list and its focusout would close it before the click landed.
    this.groupMenu.addEventListener("mousedown", (e) => e.preventDefault());
    this.groupMenu.addEventListener("pointerdown", () => (this.pressedIn = true));
    document.addEventListener("pointerup", () => (this.pressedIn = false));
    // A pointer picks on release, by the item's key: a redraw between press
    // and release (a page's state moved on) replaces the item, and a click
    // needs both on the same element. Keys still pick by click (Enter, Space).
    this.groupMenu.addEventListener("pointerup", (e) => {
      // Only a press that began in the list: not a drag in from the chip.
      if (e.button !== 0 || !this.pressedIn) return;
      const it = (e.target as HTMLElement).closest<HTMLElement>(".sheet-tabmenu-item");
      if (it?.dataset.key) this.pickFromMenu(it.dataset.key);
    });
    this.groupMenu.addEventListener("keydown", (e) => {
      const its = [...this.groupMenu.querySelectorAll<HTMLButtonElement>("button")];
      const i = its.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === "Escape") {
        this.closeGroupMenu(true);
        e.stopImmediatePropagation();
        e.preventDefault();
      } else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && its.length) {
        e.preventDefault();
        its[(i + (e.key === "ArrowDown" ? 1 : -1) + its.length) % its.length].focus();
      } else if ((e.key === "Home" || e.key === "End") && its.length) {
        e.preventDefault();
        its[e.key === "Home" ? 0 : its.length - 1].focus();
      }
    });
    // Away on a click elsewhere, focus leaving it (Tab, a framed page), or the window going.
    document.addEventListener("click", () => this.closeGroupMenu());
    this.groupMenu.addEventListener("focusout", (e) => {
      if (this.refilling) return;
      if (!this.groupMenu.contains(e.relatedTarget as Node | null)) this.closeGroupMenu();
    });
    window.addEventListener("blur", () => this.closeGroupMenu());
    this.tabsEl.addEventListener("scroll", () => this.closeGroupMenu(), { passive: true });
    this.tabsEl.addEventListener("keydown", (e) => this.stripKey(e));
    framedLinks(this.stack, (m) => (this.say.textContent = m));
    this.noteEl.className = "sheet-tabs-note";
    this.noteEl.setAttribute("role", "status");
    const strip = document.createElement("div");
    strip.className = "sheet-strip";
    this.fullBtn.type = "button";
    this.fullBtn.className = "navbar-btn sheet-full-btn";
    this.fullBtn.addEventListener("click", () => (this.full ? this.leaveFull() : this.enterFull()));
    strip.append(this.navbar.el, this.tabsEl, this.fullBtn);
    this.drawFull();
    this.pageEl.append(strip, this.stack, this.groupMenu);
    // A framed page says where it is (inject/nav.js): a link followed in it
    // is a place Back returns to.
    window.addEventListener("message", (e) => this.framed(e));
    this.divider.className = "sheet-divider";
    this.chat.onPick = (surface) => {
      this.picked = surface;
      this.drawChat();
    };
    this.body.style.setProperty("--chat-fit", `${CHAT_FIT}px`);
    this.body.style.setProperty("--chat-most", `${CHAT_MOST * 100}%`);
    this.body.append(this.chat.el, this.divider, this.pageEl);
    // The chat's share of the width, beside the page.
    splitter(this.divider, {
      zone: "sheet-chat",
      legacyKey: SPLIT_KEY,
      axis: "x",
      from: (x) => {
        const b = this.body.getBoundingClientRect();
        return (x - b.left) / b.width;
      },
      min: 0.2,
      max: CHAT_MOST,
      initial: 0.5,
      step: 0.02,
      apply: (v, snapped) => {
        this.body.style.setProperty("--chat", String(v));
        this.body.classList.toggle("chat-fit", snapped);
      },
      label: "Resize the chat",
      measure: () => {
        const w = this.body.getBoundingClientRect().width;
        return w ? this.chat.el.getBoundingClientRect().width / w : 0;
      },
      snap: () => {
        const w = this.body.getBoundingClientRect().width;
        return w ? { at: CHAT_FIT / w, hold: CHAT_HOLD / w } : null;
      },
    });
    this.card.append(this.kin, this.body);
    this.el.append(this.card);
  }

  /** Keys are this sheet's while the Dock is on screen. */
  private keysHere(): boolean {
    return this.el.getClientRects().length > 0;
  }

  /** Show a workspace: its terminal, and the Wake unless a page is up. */
  /** The place shown: a page opened for it joins its tabs. */
  here(): { workspace?: string; dir?: string } {
    return { ...this.place };
  }

  /** The workspace a link belongs to, from the panes and pages this sheet
   *  holds (linkroute.ts placeFor). */
  placeOfLink(target: { page?: string; file?: string }): string | undefined {
    return placeFor(target, this.tiles, this.pages);
  }

  /** Show workspace `ws` in the Dock, as a family chip does: the sheet
   *  enters it and the Dock follows (onPlace). */
  goTo(ws: string): void {
    if (ws === this.workspace() && this.active) return;
    // On the way to the link's page: the tab it lands on first is no stop.
    const was = this.moving;
    this.moving = true;
    this.enter({ workspace: ws });
    this.onPlace(ws);
    this.moving = was;
  }

  /** The Dock's tab was selected: keys go to the shown pane (main.ts). */
  focusMain(): boolean {
    if (this.el.hidden) return false;
    // Full screen, the terminal is covered: the page keeps the keys.
    if (this.full) {
      this.stack.focus();
      return true;
    }
    return this.chat.focusTerm();
  }

  /** `show`: "wake" or "plan" go to that tab even when the workspace is
   *  already up. `pane`: show that pane's terminal (a pane row on the board). */
  focusWorkspace(ws: string, show = "any", pane = ""): void {
    const entering = ws !== this.workspace() || !this.active;
    if (entering) {
      // From one workspace to another (not the first one shown): the pane
      // and its pages come in from the board's side.
      if (ws !== this.workspace() && this.workspace() && !this.el.hidden) slideIn(this.body, -12);
      if (ws !== this.workspace()) this.nav.clear();
      this.enter({ workspace: ws }, true, pane);
      if (!this.active) this.select(WAKE);
    } else if (pane) {
      this.picked = pane;
      this.drawChat();
    }
    if (show === "wake") this.select(WAKE, true);
    else if (show === "plan") {
      const plan = planTab(this.tabs);
      if (plan) this.select(plan.key, true);
    }
  }

  /** Follow the panes, so the chat beside a page stays live, and each
   *  workspace's open pages, for the tabs. */
  async start(): Promise<void> {
    await listen<WallFrame>("wall:frame", (e) => {
      this.tiles = e.payload.tiles;
      if (!this.el.hidden) {
        this.drawChat();
        this.followDir();
      }
    });
    await listen<{ pages?: NowPage[]; families?: FamilyBrief[] }>("views:frame", (e) => {
      const fams = e.payload.families ?? [];
      if (JSON.stringify(fams) !== JSON.stringify(this.families)) {
        this.families = fams;
        if (!this.el.hidden) this.drawKin();
      }
      const pages = e.payload.pages ?? [];
      if (JSON.stringify(pages) === JSON.stringify(this.pages)) return;
      this.pages = pages;
      const fresh = this.noteSeen(pages);
      if (!this.el.hidden) {
        this.syncTabs();
        // A page opened or closed: the Wake reads its root, or stops.
        this.followDir();
        // The sheet was entered before its pages were known: start on one now.
        if (!this.active) this.pickTab();
        // A page that just opened comes forward over a Wake the sheet picked,
        // and one that waits on you (an ask) over a tab the sheet picked by
        // itself; never over a tab the person picked, the Wake included.
        else if (this.active === WAKE && !this.byHand) this.raise(fresh);
        else if (!this.byHand) this.raise(fresh.filter((p) => p.waiting));
      }
    });
    // shell.rs's keys: they work with focus in a framed page too.
    await listen<string>("sheet:key", (e) => {
      if (!this.keysHere()) return;
      // ⌘E goes to the Wake and back (in the Dock, bringing a hidden column
      // back too); ⌘⇧E goes round (cycle); ⌘⇧ and a letter, a group.
      // (Back and forward come through main.ts, which knows the view.)
      if (e.payload === "wake") this.wakeKey();
      else if (e.payload === "hide") this.cycle();
      else if (e.payload === "next" || e.payload === "prev") this.step(e.payload === "next" ? 1 : -1);
      else if (e.payload.startsWith("group:")) this.jumpTo(e.payload.slice("group:".length) as GroupId);
    });
    // Frames go out only on change: start from the latest one.
    const [f, v] = await Promise.all([invoke<WallFrame | null>("wall_frame"), invoke<{ pages?: NowPage[]; families?: FamilyBrief[] } | null>("views_frame")]);
    if (f) this.tiles = f.tiles;
    if (v?.pages) this.pages = v.pages;
    this.noteSeen(this.pages);
    if (v?.families) this.families = v.families;
    if (!this.el.hidden) {
      this.drawChat();
      this.drawKin();
      this.syncTabs();
    }
  }

  /** The agent pane for the page's workspace (or the one working in its directory). */
  private tile(): Tile | undefined {
    const { workspace, dir } = this.place;
    // An agent's pane first; else the workspace's terminal (an agent not
    // recognised yet, at a trust prompt say, is still worth showing live).
    const agents = this.tiles.filter((t) => t.agent && t.state !== "ended");
    const d = (dir ?? "").replace(/\/+$/, "");
    const here = (t: Tile) => (workspace ? t.workspace === workspace : !!d && (t.cwd === d || t.cwd.startsWith(d + "/")));
    const picked = this.picked ? this.tiles.find((t) => t.surface === this.picked && here(t)) : undefined;
    return picked ?? agents.find(here) ?? this.tiles.find(here);
  }

  /** Every live pane of the page's workspace, for the chat's tabs. */
  private paneTiles(): Tile[] {
    const t = this.tile();
    return t ? this.tiles.filter((x) => x.workspace === t.workspace) : [];
  }

  /** The workspace the sheet is for: named, or the agent's in its directory. */
  private workspace(): string {
    return this.place.workspace ?? this.tile()?.workspace ?? "";
  }

  /** The worktree directory, for the Wake: named, else the agent's cwd. */
  private dir(): string {
    return this.place.dir ?? this.tile()?.cwd ?? "";
  }

  /** The family strip: folded into the pane toolbar when a pane is shown,
   *  or drawn across the top when no pane is shown yet. */
  private drawKin(): void {
    const ws = this.workspace();
    const kin = ws ? familyOf(this.families, ws) : undefined;
    this.chat.setKin(kin ?? null);
    this.kin.hidden = !kin || this.body.classList.contains("with-chat");
    if (this.kin.hidden || !kin) return;
    const { fam, member } = kin;
    const label = document.createElement("span");
    label.className = "sheet-kin-label";
    label.textContent = `family · ${fam.parent} · ${fam.done}/${fam.total} done`;
    const chips = fam.members.map((m, i) => {
      const b = document.createElement("button");
      b.type = "button";
      const here = m === member || m.slug === member.slug;
      b.className = `sheet-kin-chip${here ? " here" : ""}${m.phase === "done" ? " done" : ""}`;
      const name = document.createElement("b");
      name.textContent = m.role === "parent" ? `${m.slug} (parent)` : m.slug;
      const state = document.createElement("span");
      state.textContent = memberState(fam, m);
      b.append(name, state);
      b.title = m.ws ? `${m.slug} · ${state.textContent}` : `${m.slug} has no open workspace`;
      b.disabled = !m.ws || here;
      b.setAttribute("aria-current", here ? "true" : "false");
      b.addEventListener("click", () => {
        if (!m.ws) return;
        this.enter({ workspace: m.ws });
        this.onPlace(m.ws);
      });
      b.dataset.n = String(i);
      return b;
    });
    this.kin.replaceChildren(label, ...chips);
  }

  /** The workspace's own colour (the one crew registered) on the sheet as
   *  --ws-raw: the band across its top and the swatch before its name wear
   *  it (index.html lifts it per theme as --ws). Only a plain hex gets
   *  through, as on the board; none leaves the band clear. */
  private paintWs(): void {
    const ws = this.workspace();
    const hex = ws ? hexOf(this.tiles.find((t) => t.workspace === ws && t.color)?.color) : "";
    if (hex) this.el.style.setProperty("--ws-raw", hex);
    else this.el.style.removeProperty("--ws-raw");
    // A workspace just made here: the first time its colour shows, the band
    // sweeps in from the left, once. A switch never moves it (rubric: the
    // most frequent act does not animate); this is the rare moment that may.
    // It is cleared when it ends: a class left on would replay each time the
    // Dock is shown again (WebKit restarts a CSS animation after display:none).
    // A switch away before the colour arrives drops it, so it never plays on
    // a switch back.
    if (this.sweepWs && ws !== this.sweepWs) this.sweepWs = "";
    if (hex && ws && ws === this.sweepWs) {
      this.sweepWs = "";
      this.card.classList.remove("ws-sweep");
      void this.card.offsetWidth;
      this.card.classList.add("ws-sweep");
    }
    this.el.classList.toggle("ws-owned", !!hex);
    this.el.classList.toggle("ws-near-attend", !!hex && nearAttend(hex));
    // The window's bar names it too, where it never gives way (index.html #here).
    const here = document.getElementById("here");
    const name = ws ? this.tiles.find((t) => t.workspace === ws)?.workspace_title ?? "" : "";
    // The board hashes the workspace's id when it has no title: so does this.
    const flagName = name || ws;
    this.el.dataset.flag = String(flagOf(flagName));
    if (here) {
      here.hidden = !name;
      here.dataset.flag = String(flagOf(flagName));
      if (hex) here.style.setProperty("--ws-raw", hex);
      else here.style.removeProperty("--ws-raw");
      here.classList.toggle("near", !!hex && nearAttend(hex));
      const label = here.querySelector("span");
      if (label && label.textContent !== name) label.textContent = name;
      here.title = name ? `You are in ${name}` : "";
    }
  }

  /** A workspace just made here (dock.ts onMade): its band sweeps in once. */
  private sweepWs = "";
  sweepFor(ws: string): void {
    this.sweepWs = ws;
    this.paintWs();
  }

  /** The colour of the workspace whose worktree is `dir`, for the Wake's
   *  picker: "" when no live pane works there. */
  colorOfDir(dir: string): string {
    if (!dir) return "";
    const t = this.tiles.find((x) => x.color && (x.root === dir || x.cwd === dir));
    return hexOf(t?.color);
  }

  /** The name of the workspace whose worktree is `dir`, as the pane and the
   *  board name it (its flag's pattern hashes this); "" when none works there. */
  titleOfDir(dir: string): string {
    if (!dir) return "";
    // The worktree's own workspace first: another one can have a pane whose
    // cwd sits in this folder.
    const t = this.tiles.find((x) => x.root === dir) ?? this.tiles.find((x) => x.cwd === dir);
    return t ? t.workspace_title || t.workspace : "";
  }

  private drawChat(): void {
    const t = this.tile();
    this.paintWs();
    const hadChat = this.body.classList.contains("with-chat");
    this.body.classList.toggle("with-chat", !!t);
    if (hadChat !== !!t) this.drawKin();
    this.fold();
    if (t) this.chat.show(t, this.paneTiles());
    // The chat's workflow views follow this pane, in this sheet. Read again:
    // show() can take a chat just started and redraw for it (onPick), and
    // placing `t` after that would put the rail back on the old pane.
    const now = this.tile();
    chatFlow.place(this, now?.view === "chat" ? now : undefined);
  }

  /** Show a file's content: images as an image, HTML with scripts off, PDFs framed. */
  show(s: Shown, away: Away | null, place: { workspace?: string; dir?: string } = {}): void {
    this.enter(place, false);
    this.pageHidden = false;
    // Keyed by its path, so two README.md files keep a tab each.
    const key = `file:${away?.kind === "file" ? away.path : s.title}`;
    this.drop(key);
    this.addTab({ key, kind: "file", label: s.title, state: "", waiting: false, now: false, el: null, shown: s, away });
    this.select(key, true);
  }

  /** A local web page (a dev server on localhost) framed as a tab, with a
   *  way out to the browser for one that will not be framed. */
  openWeb(url: string, place: { workspace?: string; dir?: string } = {}, title = "", sandbox?: string): void {
    this.enter(place, false);
    // Opened by a click: seen, even if the side column was folded away.
    this.pageHidden = false;
    const key = `web:${url}`;
    this.drop(key);
    // A caller's title (a chat visual's), else the page's host and path.
    const label = title || webLabel(url);
    this.addTab({ key, kind: "web", label, state: "", waiting: false, now: false, el: null, web: url, sandbox, away: { kind: "web", url } });
    this.select(key, true);
  }

  async open(p: Page): Promise<void> {
    this.enter({ workspace: p.workspace, dir: p.dir }, false);
    this.pageHidden = false;
    // A page's tab is its path without the query (lookout's ?t=, the runs
    // page's ?back=), so it reuses the workspace's live tab; the query stays
    // in the frame's address (page.path).
    const key = bareOf(p.path);
    const t = this.tabs.find((x) => x.key === key);
    const away = pageAway(p);
    if (t) {
      // Another query (a fresh lookout token): the frame loads it again.
      if (t.el && t.page && t.page.path !== p.path) {
        t.el.remove();
        t.el = null;
        t.at = undefined;
      }
      t.page = p;
      t.away = away;
    } else this.addTab({ key, kind: kindOf(key), label: p.title, state: "", waiting: false, now: false, el: null, page: p, away });
    this.select(key, true);
  }

  // ---- hooks for the chat's workflow views (chat_rail.ts, chat_phase.ts) ----

  /** Keep a tab `key` holding `el`, an element the app draws, under `kind`'s
   *  group, without showing it. A second call updates its label. */
  surface(key: string, kind: string, label: string, el: HTMLElement): void {
    const t = this.tabs.find((x) => x.key === key);
    if (t) {
      if (t.label !== label) {
        t.label = label;
        this.drawTabs();
      }
      return;
    }
    this.addTab({ key, kind, label, state: "", waiting: false, now: false, el: null, own: el });
    this.drawTabs();
  }

  /** Show tab `key` because the session's phase moved there: not over a tab
   *  the person picked (`hand` is their own click on the rail), and never
   *  moving focus. False while no such tab is open yet. */
  follow(key: string, hand = false): boolean {
    const t = this.tabs.find((x) => x.key === bareOf(key));
    if (!t) return false;
    if (this.active === t.key) return true;
    if (this.byHand && !hand) return true;
    if (hand) this.pageHidden = false;
    this.select(t.key, hand);
    return true;
  }

  /** Open the sheet for a place: another place starts its tabs afresh. */
  private enter(place: { workspace?: string; dir?: string }, pick = true, pane = ""): void {
    // The same workspace is the same place, however a caller names it.
    const where = () => this.workspace() || this.dir();
    const was = this.el.hidden ? null : where();
    this.place = place;
    if (was !== where()) this.reset();
    if (pane) this.picked = pane;
    this.el.hidden = false;
    // Sync tabs and pick the initial tab before drawChat() so fold() does not
    // transiently unfold the side column while this.active is "" (which would
    // squish the outgoing chat before takeGhost() snapshots it).
    this.body.classList.toggle("with-chat", !!this.tile());
    this.syncTabs();
    if (pick) this.pickTab();
    this.drawChat();
    this.drawKin();
    this.say.textContent = "";
  }

  /** Remember these pages as seen; return the ones that were not. The first
   *  call only remembers: pages open before the app looked are not new. */
  private noteSeen(pages: NowPage[]): NowPage[] {
    const key = (p: NowPage) => `${p.ws}\n${p.path}`;
    const fresh = this.seeded ? pages.filter((p) => !this.seen.has(key(p))) : [];
    this.seeded = true;
    for (const p of pages) this.seen.add(key(p));
    return fresh;
  }

  /** Bring forward the newest of these pages that is this workspace's:
   *  its plan, else one waiting on you, else any. */
  private raise(fresh: NowPage[]): void {
    const ws = this.workspace();
    const mine = fresh.filter((p) => p.ws === ws && this.tabs.some((t) => t.key === p.path));
    const p = mine.find((x) => x.kind === "plan") ?? mine.find((x) => x.waiting) ?? mine[0];
    if (p) {
      // A new page wants to be seen, even if the side column was hidden.
      this.pageHidden = false;
      this.select(p.path);
    }
  }

  /** A new place starts on a page, not blank: its plan, else what waits on you, else the Wake. */
  private pickTab(): void {
    if (this.active && this.tabs.some((t) => t.key === this.active)) return;
    const pages = this.tabs.filter((t) => t.key !== WAKE);
    const t = planTab(pages) ?? pages.find((x) => x.waiting) ?? pages[0];
    this.select((t ?? this.tabs.find((x) => x.key === WAKE))?.key ?? WAKE);
  }

  /** A page hidden now is unloaded in UNLOAD_AFTER if it is still hidden
   *  then: a seamux page only (a web tab or a shown file has no place to come
   *  back to). Its tab stays, and remembers where the page was. */
  private letGoLater(key: string, el: HTMLElement): void {
    const at = Date.now();
    this.hidAt.set(el, at);
    window.setTimeout(() => {
      const t = this.tabs.find((x) => x.key === key);
      if (!t || t.el !== el || !el.hidden || this.hidAt.get(el) !== at || t.key === this.active) return;
      if (t.key === WAKE || t.web || t.shown || !t.page || !el.querySelector("iframe")) return;
      const path = t.at ?? t.page.path;
      t.want = { path, y: this.ys.get(el) };
      t.at = undefined;
      el.remove();
      t.el = null;
    }, UNLOAD_AFTER);
  }

  /** A tab opened here joins its kind's place in the strip, so ⌃Tab and ⌃⇧Tab
   *  step through the tabs in the order the strip draws them. */
  private addTab(t: Tab): void {
    this.tabs = ordered([...this.tabs, t]);
  }

  private drop(key: string): void {
    const t = this.tabs.find((x) => x.key === key);
    t?.el?.remove();
    this.tabs = this.tabs.filter((x) => x.key !== key);
  }

  private reset(): void {
    for (const t of this.tabs) if (t.key !== WAKE) t.el?.remove();
    this.tabs = this.tabs.filter((t) => t.key === WAKE);
    this.active = "";
    this.back = "";
    this.lastIn.clear();
    this.closeGroupMenu();
    // Another workspace: its Wake starts without the last one's preview.
    this.wake?.clearPreview();
    this.byHand = false;
    this.picked = "";
    this.pageHidden = false;
    // The chat's phase pages went with the tabs: each pane follows its phase again.
    chatFlow.forget();
  }

  /** The tabs: the Wake, this workspace's open pages, then the rest opened here. */
  private syncTabs(): void {
    const ws = this.workspace();
    const wake: Tab = this.tabs.find((t) => t.key === WAKE) ?? { key: WAKE, kind: WAKE, label: "Wake", state: "", waiting: false, now: false, el: null };
    const live = this.pages
      .filter((p) => p.ws === ws)
      .map((p): Tab => {
        const had = this.tabs.find((t) => t.key === p.path);
        return {
          key: p.path, kind: p.kind, label: p.label, state: p.state, waiting: p.waiting, now: true, el: had?.el ?? null,
          at: had?.at, want: had?.want,
          page: had?.page ?? { path: p.path, title: p.label, workspace: ws }, away: had?.away ?? pageAway({ path: p.path, workspace: ws }),
        };
      });
    // A page that left the list (answered, closed) keeps its tab while it is shown.
    const rest = this.tabs.filter((t) => t.key !== WAKE && !live.some((l) => l.key === t.key) && (!t.now || t.key === this.active));
    for (const t of this.tabs) if (t.key !== WAKE && !live.some((l) => l.key === t.key) && !rest.includes(t)) t.el?.remove();
    this.tabs = ordered([wake, ...live, ...rest.map((t) => ({ ...t, waiting: false }))]);
    this.drawTabs();
  }

  /** The strip: the Wake, then one chip per group that has a tab. A chip
   *  at rest names only its kind (with a count, and a dot when one of its
   *  pages waits on you), so every kind fits; the chip shown also names its
   *  page. A kind with several lists them from its count. */
  private drawTabs(): void {
    const chips: HTMLElement[] = [];
    this.groupTabs.clear();
    const wake = this.tabs.find((t) => t.key === WAKE);
    if (wake) chips.push(this.chip(wake, "Wake", [wake], "⌘E", "This workspace's Wake (⌘E, and again to go back)"));
    for (const g of GROUPS) {
      const its = round(this.tabs.filter((t) => groupOf(t.kind) === g.id));
      if (!its.length) continue;
      const k = face(this.tabs, g.id, this.active, this.lastIn.get(g.id) ?? "");
      const t = its.find((x) => x.key === k) ?? its[0];
      const waits = its.filter((x) => x.waiting).length;
      const tip = [
        `${g.label}: ${t.label}${t.state ? " · " + t.state : ""}`,
        waits ? `${waits} ${waits === 1 ? "needs" : "need"} you` : "",
        `⌘⇧${g.key}${its.length > 1 ? `, again for the next of ${its.length}` : ""}`,
      ].filter(Boolean).join(" · ");
      chips.push(this.chip(t, g.label, its, `⌘⇧${g.key}`, tip, g.id));
    }
    // Roving focus, as in the pane row: one Tab stop, arrows between chips.
    const on = chips.find((c) => c.classList.contains("on")) ?? chips[0];
    for (const c of chips) c.querySelector<HTMLButtonElement>(".sheet-tab")!.tabIndex = c === on ? 0 : -1;
    // A redraw (a page's state moved on) keeps the chip that had focus.
    // If the page shown changed meanwhile (a key), focus follows it, so a
    // ring never marks a chip that is not the one shown.
    const had = (document.activeElement as HTMLElement | null)?.closest?.(".sheet-grp") as HTMLElement | null;
    const hadKind = had && this.tabsEl.contains(had) ? (this.drawnActive === this.active ? had.dataset.kind : on.dataset.kind) : undefined;
    this.drawnActive = this.active;
    // An open list stays open over a redraw, rebuilt from the new chip, on the item that had focus.
    const listFor = this.groupMenu.hidden ? "" : this.groupMenu.dataset.for ?? "";
    const listAt = [...this.groupMenu.querySelectorAll("button")].indexOf(document.activeElement as HTMLButtonElement);
    // The page shown, named after the chips so no chip moves when it changes;
    // the Wake's name is the workspace's, above.
    const shown = this.tabs.find((x) => x.key === this.active);
    const title = document.createElement("span");
    title.className = "sheet-tab-title";
    if (shown && shown.key !== WAKE) title.append(...tabWords(shown));
    this.tabsEl.replaceChildren(...chips, title, this.noteEl);
    if (listFor) {
      const chip = chips.find((c) => c.dataset.group === listFor);
      const its = chip ? this.groupTabs.get(listFor) : undefined;
      if (chip && its && its.length > 1) this.fillGroupMenu(chip, its, chip.querySelector<HTMLElement>(".sheet-tab")!, listAt);
      else this.closeGroupMenu();
    }
    if (hadKind) {
      const b = chips.find((c) => c.dataset.kind === hadKind)?.querySelector<HTMLButtonElement>(".sheet-tab");
      if (b) {
        for (const c of chips) c.querySelector<HTMLButtonElement>(".sheet-tab")!.tabIndex = -1;
        b.tabIndex = 0;
        b.focus();
      }
    }
    this.tabsEl.querySelector(".on")?.scrollIntoView({ inline: "nearest", block: "nearest" });
  }

  /** One chip: a button for tab `t`, and for a group of several, a count
   *  that lists them. A click on the chip of the group shown lists them too. */
  private chip(t: Tab, kind: string, its: Tab[], key: string, tip: string, group?: GroupId): HTMLElement {
    const on = its.some((x) => x.key === this.active);
    const waiting = its.some((x) => x.waiting);
    const wrap = document.createElement("span");
    wrap.className = "sheet-grp" + (on ? " on" : "") + (waiting ? " waiting" : "") + (t.key === WAKE ? " wake" : "");
    wrap.dataset.kind = group ?? WAKE;
    wrap.setAttribute("role", "presentation");
    const b = document.createElement("button");
    b.type = "button";
    b.className = "sheet-tab" + (on ? " on" : "");
    b.setAttribute("role", "tab");
    b.setAttribute("aria-selected", String(on));
    // A kind's key, whole: ⌘⇧ and its letter, never a bare letter to type.
    const k = document.createElement("kbd");
    if (key.startsWith("⌘⇧")) {
      const mod = document.createElement("span");
      mod.className = "mod";
      mod.textContent = "⌘⇧";
      k.append(mod, key.slice(2));
    } else k.textContent = key;
    const kindEl = document.createElement("span");
    kindEl.className = "sheet-tab-kind";
    kindEl.textContent = kind;
    // The word first, then its key: every chip reads the same way, and keeps
    // its key when shown, so switching pages never moves the chips beside it.
    b.append(kindEl);
    // The dot sits by the kind it belongs to, before any name that may clip.
    if (waiting) b.append(needsYou(its.filter((x) => x.waiting).length));
    b.append(k);
    // The page shown is named after the chips (drawTabs), not inside its
    // chip: a name that grew the chip moved every chip beside it.
    b.title = tip;
    b.setAttribute("aria-label", tip);
    const many = !!group && its.length > 1;
    b.addEventListener("click", (e) => {
      if (on && many) {
        e.stopPropagation();
        this.toggleGroupMenu(wrap, its, b);
      } else {
        this.pageHidden = false;
        this.select(t.key, true);
      }
    });
    if (many) {
      // ↓ on a chip lists its pages, as its count does.
      b.addEventListener("keydown", (e) => {
        if (e.key !== "ArrowDown") return;
        e.preventDefault();
        e.stopPropagation();
        this.toggleGroupMenu(wrap, its, b);
      });
    }
    wrap.append(b);
    if (many) {
      wrap.dataset.group = group;
      this.groupTabs.set(group!, its);
      const more = document.createElement("button");
      more.type = "button";
      more.tabIndex = -1;
      more.className = "sheet-tab-more";
      more.setAttribute("aria-haspopup", "menu");
      more.setAttribute("aria-expanded", "false");
      more.title = `All ${its.length} ${kind.toLowerCase()} pages`;
      more.setAttribute("aria-label", more.title);
      // On the chip shown, where it is in the round: "2/3".
      // Beside a badge of how many wait, a second bare number would read as
      // one; there the count is the caret alone, and its tooltip says it.
      const at = its.findIndex((x) => x.key === this.active);
      const badge = its.filter((x) => x.waiting).length > 1;
      const n = document.createElement("span");
      n.textContent = at >= 0 ? `${at + 1}/${its.length}` : badge ? "" : String(its.length);
      more.append(n, mark("M3 4.5 5 6.5 7 4.5"));
      more.addEventListener("click", (e) => {
        e.stopPropagation();
        this.toggleGroupMenu(wrap, its, b);
      });
      wrap.append(more);
    }
    return wrap;
  }

  /** ← → Home End move between the chips; Enter or Space picks one. */
  private stripKey(e: KeyboardEvent): void {
    const tabs = [...this.tabsEl.querySelectorAll<HTMLButtonElement>(".sheet-tab")];
    const i = tabs.indexOf(document.activeElement as HTMLButtonElement);
    if (i < 0) return;
    const to = e.key === "ArrowRight" ? (i + 1) % tabs.length : e.key === "ArrowLeft" ? (i - 1 + tabs.length) % tabs.length
      : e.key === "Home" ? 0 : e.key === "End" ? tabs.length - 1 : -1;
    if (to < 0) return;
    e.preventDefault();
    e.stopPropagation();
    for (const t of tabs) t.tabIndex = -1;
    tabs[to].tabIndex = 0;
    tabs[to].focus();
  }

  /** The list of a group's tabs under its chip, the one shown marked; or
   *  away, when it is already open for that chip. `from`: what opened it,
   *  where Escape puts focus back. */
  private toggleGroupMenu(chip: HTMLElement, its: Tab[], from: HTMLElement): void {
    const g = chip.dataset.group ?? "";
    if (!this.groupMenu.hidden && this.groupMenu.dataset.for === g) return this.closeGroupMenu();
    if (this.menuShut.group === g && Date.now() - this.menuShut.at < 300) return;
    this.closeGroupMenu();
    this.fillGroupMenu(chip, its, from, "shown");
  }

  /** Draw the list under `chip`. `focus`: "shown" puts focus on the tab
   *  shown (or the first); a number, on that item (a redraw keeping its
   *  place); -1 leaves focus where it is. */
  private fillGroupMenu(chip: HTMLElement, its: Tab[], from: HTMLElement, focus: "shown" | number): void {
    const g = chip.dataset.group ?? "";
    this.menuFrom = from;
    this.groupMenu.dataset.for = g;
    this.refilling = true;
    const label = GROUPS.find((x) => x.id === g)?.label ?? "Pages";
    const ws = this.tiles.find((x) => x.workspace === this.workspace());
    this.groupMenu.replaceChildren(
      menuHead(`${ws?.workspace_title || this.workspace() || "This workspace"} · ${label}`),
      ...its.map((t) => {
        const i = document.createElement("button");
        i.type = "button";
        i.className = "sheet-tabmenu-item" + (t.key === this.active ? " on" : "");
        i.dataset.key = t.key;
        i.setAttribute("role", "menuitemradio");
        i.setAttribute("aria-checked", String(t.key === this.active));
        // Every row keeps the dot's place, so the names line up.
        const slot = document.createElement("span");
        slot.className = "sheet-tabmenu-dot";
        if (t.waiting) slot.append(needsYou());
        i.append(slot, ...tabWords(t));
        i.title = `${t.label}${t.state ? " · " + t.state : ""}${t.waiting ? " · needs you" : ""}`;
        // A pointer's pick is pointerup's (above); this is the keyboard's.
        i.addEventListener("click", (e) => {
          if (e.detail === 0) this.pickFromMenu(t.key);
        });
        return i;
      }),
    );
    // Fixed, under the chip: the strip scrolls sideways and would clip it.
    const r = chip.getBoundingClientRect();
    this.groupMenu.hidden = false;
    const w = this.groupMenu.offsetWidth;
    this.groupMenu.style.left = `${Math.max(8, Math.min(r.left, window.innerWidth - w - 8))}px`;
    this.groupMenu.style.top = `${r.bottom + 7}px`;
    pointNub(this.groupMenu, chip, true);
    chip.querySelector(".sheet-tab-more")?.setAttribute("aria-expanded", "true");
    const items = [...this.groupMenu.querySelectorAll<HTMLButtonElement>("button")];
    this.refilling = false;
    if (focus === "shown") (items.find((i) => i.classList.contains("on")) ?? items[0])?.focus();
    else if (focus >= 0) items[Math.min(focus, items.length - 1)]?.focus();
  }

  /** A page picked from a group's list: shown, and the list away. */
  private pickFromMenu(key: string): void {
    this.closeGroupMenu();
    this.pageHidden = false;
    this.select(key, true);
  }

  private closeGroupMenu(refocus = false): void {
    if (this.groupMenu.hidden) return;
    const g = this.groupMenu.dataset.for ?? "";
    this.groupMenu.hidden = true;
    this.groupMenu.dataset.for = "";
    pointNub(this.groupMenu, null);
    this.menuShut = { group: g, at: Date.now() };
    [...this.tabsEl.querySelectorAll<HTMLElement>(".sheet-grp")]
      .find((x) => x.dataset.group === g)
      ?.querySelector(".sheet-tab-more")
      ?.setAttribute("aria-expanded", "false");
    const from = this.menuFrom;
    this.menuFrom = null;
    if (refocus && from?.isConnected) from.focus();
  }

  /** ⌘⇧ and a group's letter: that group's tab, or its next one when it is
   *  shown already (sheetgroups.ts's jump). Picking by key means to see it,
   *  so a hidden column comes back. */
  private jumpTo(group: GroupId): void {
    const g = GROUPS.find((x) => x.id === group);
    if (!g) return;
    this.closeGroupMenu();
    const key = jump(this.tabs, group, this.active, this.lastIn.get(group) ?? "");
    if (!key) return this.flash(group === "other" ? "nothing else open here" : `no ${g.label.toLowerCase()} open here`);
    this.pageHidden = false;
    this.select(key, true);
  }

  /** A failed open, said where the sheet says its own errors (the tab
   *  strip's note, or the chat row's when the page side is folded), for a
   *  few seconds and not dimmed. */
  notice(text: string): void {
    const at = this.isFolded() ? this.say : this.noteEl;
    at.textContent = text;
    at.classList.remove("quiet");
    clearTimeout(this.sayTimer);
    this.sayTimer = window.setTimeout(() => {
      if (at.textContent === text) at.textContent = "";
    }, 6000);
  }

  /** A quiet word at the end of the strip, where the eye is after a key,
   *  that goes again after a moment. With the column hidden, the strip is
   *  too: it goes in the terminal's row instead. */
  private flash(text: string): void {
    const at = this.isFolded() ? this.say : this.noteEl;
    at.textContent = text;
    at.classList.add("quiet");
    clearTimeout(this.sayTimer);
    this.sayTimer = window.setTimeout(() => {
      if (at.textContent === text) at.textContent = "";
      at.classList.remove("quiet");
    }, 2500);
  }

  /** ⌘E in the Dock: the Wake, with the column brought back if it was
   *  hidden; on the Wake already, back to the page before it. */
  private wakeKey(): void {
    if (this.active === WAKE && !this.isFolded()) {
      // The page before the Wake; if it has closed, the first page open.
      const back = this.tabs.find((t) => t.key === this.back && t.key !== WAKE) ?? this.tabs.find((t) => t.key !== WAKE);
      if (back) {
        this.pageHidden = false;
        this.select(back.key, true);
        slideIn(this.stack, -16);
      } else this.flash("no page to go back to");
      return;
    }
    this.pageHidden = false;
    // Asked for by key: the Wake stays open beside the terminal from now on.
    if (this.body.classList.contains("with-chat") && !this.wakeOpen) {
      this.wakeOpen = true;
      try {
        localStorage.setItem(WAKE_OPEN_KEY, "1");
      } catch {
        // A private window: the choice lasts this session.
      }
    }
    const was = this.active;
    this.select(WAKE, true);
    if (was !== WAKE) slideIn(this.stack, 16);
  }

  private setWakeOpen(on: boolean): void {
    this.wakeOpen = on;
    try {
      localStorage.setItem(WAKE_OPEN_KEY, on ? "1" : "0");
    } catch {
      // A private window: the choice lasts this session.
    }
    this.fold();
  }

  /** The Dock's side column folds away and the terminal takes the width:
   *  the Wake while it is closed (the remembered choice), a page (a plan, a
   *  review, an ask) while it is hidden by hand. */
  private isFolded(): boolean {
    // With no terminal to widen (a workspace before its first pane), the column stays.
    if (this.full || !this.body.classList.contains("with-chat")) return false;
    return this.active === WAKE ? !this.wakeOpen : this.pageHidden;
  }

  private fold(): void {
    const folded = this.isFolded();
    this.body.classList.toggle("page-folded", folded);
    this.drawAway(folded);
    // One button, always there in the Dock: it says what it brings back, or hides.
    const t = this.tabs.find((x) => x.key === this.active);
    const what = this.active === WAKE || !t ? "Wake" : t.kind === "page" ? "page" : t.kind;
    this.wakeBtn.title = folded ? `Show the ${what} beside the terminal${this.active === WAKE ? " (⌘E)" : ""}` : "Hide the side column";
    // Hidden, the column cannot show a page that waits on you: its button does.
    const waits = folded ? this.tabs.filter((x) => x.waiting).length : 0;
    if (waits) this.wakeBtn.title += ` · ${waits} ${waits === 1 ? "needs" : "need"} you`;
    this.wakeBtn.classList.toggle("waiting", waits > 0);
    this.wakeBtn.setAttribute("aria-label", this.wakeBtn.title);
    this.wakeBtn.setAttribute("aria-pressed", String(!folded));
    this.wakeBtn.classList.toggle("on", !folded);
    this.wakeBtn.hidden = !this.body.classList.contains("with-chat");
  }

  /** ⌘⇧E in the Dock: the side column, then the Wake full screen, then the
   *  column hidden, and round. With no terminal nothing hides: on and off. */
  private cycle(): void {
    if (this.full) this.leaveFull(true);
    else if (this.isFolded()) this.toggleSide();
    else this.enterFull();
  }

  /** The Wake over the board, the terminal and the column: all of the Dock
   *  under the window's top bar. Its strip stays, for the other pages. */
  private enterFull(): void {
    this.fullFrom = { key: this.active, keys: this.chat.el.contains(document.activeElement) };
    this.full = true;
    this.drawFull();
    this.quietly(() => this.select(WAKE, true));
    this.stack.focus();
  }

  /** Back to the columns, on the tab that was up unless another was picked
   *  meanwhile. `hide`: with the side column hidden. */
  leaveFull(hide = false): void {
    if (!this.full) return;
    this.full = false;
    const back = this.fullFrom.key;
    if (this.active === WAKE && back !== WAKE && this.tabs.some((t) => t.key === back)) this.quietly(() => this.select(back, true));
    if (hide && this.body.classList.contains("with-chat")) {
      if (this.active === WAKE) this.setWakeOpen(false);
      else this.pageHidden = true;
    }
    this.drawFull();
    this.fold();
    if (this.fullFrom.keys) requestAnimationFrame(() => !this.full && this.keysHere() && this.chat.focusTerm());
  }

  private drawFull(): void {
    this.el.classList.toggle("full", this.full);
    this.el.parentElement?.classList.toggle("full", this.full);
    // Focusable only then: where the keys go while the terminal is covered.
    if (this.full) this.stack.tabIndex = -1;
    else this.stack.removeAttribute("tabindex");
    const b = this.fullBtn;
    b.title = this.full ? "Back to the Dock" : "Full-screen Wake (⌘⇧E)";
    b.setAttribute("aria-label", b.title);
    b.setAttribute("aria-pressed", String(this.full));
    b.replaceChildren(mark(this.full ? "M4 1v3H1M6 9V6h3" : "M6 1.5h2.5V4M4 8.5H1.5V6M8.5 1.5 6 4M1.5 8.5 4 6"));
  }

  /** `f`, with nothing recorded for Back. */
  private quietly(f: () => void): void {
    const was = this.moving;
    this.moving = true;
    try {
      f();
    } finally {
      this.moving = was;
    }
    this.drawNav();
  }

  private stands = (s: Place): boolean => s.ws === this.workspace() || this.tiles.some((t) => t.workspace === s.ws);

  private drawNav(): void {
    this.navbar.show(!!this.nav.peek(-1, this.stands), !!this.nav.peek(1, this.stands));
  }

  private stopKey(key: string): string {
    return `${this.workspace() || this.dir()}\n${key}`;
  }

  /** The tab shown is where the person now is. */
  private record(t: Tab): void {
    if (this.moving) return;
    this.nav.visit({ key: this.stopKey(t.key), path: t.at ?? undefined, ws: this.workspace() || this.dir(), place: { ...this.place }, tab: { ...t, el: null, at: undefined, want: undefined } });
  }

  /** Back (-1) or forward (1), through tabs and places within a page; into
   *  another workspace when a link came from there. */
  travel(by: 1 | -1): void {
    const s = this.nav.go(by, this.stands);
    if (!s) return this.flash(by < 0 ? "nothing to go back to" : "nothing to go forward to");
    this.quietly(() => {
      const crossed = s.ws !== (this.workspace() || this.dir());
      if (crossed) this.enter(s.place, false);
      let t = this.tabs.find((x) => x.key === s.tab.key);
      if (!t) {
        this.addTab({ ...s.tab, now: false, waiting: false });
        t = this.tabs.find((x) => x.key === s.tab.key)!;
      }
      this.pageHidden = false;
      const f = t.el?.querySelector("iframe");
      if (s.path && !t.web && !t.shown) {
        if (f && t.at !== s.path) {
          if (moveFrame(f, t.at, s.path, s.y) === "loads") t.want = { path: s.path, y: s.y };
        } else if (!f && t.page) t.want = { path: s.path, y: s.y };
        t.at = s.path;
      }
      if (t.key === WAKE && !this.full && !this.wakeOpen) this.wakeOpen = true;
      this.select(t.key, true);
      // Back comes in from the left, forward from the right.
      slideIn(crossed ? this.body : this.stack, by * 16);
      if (crossed && s.place.workspace) this.onPlace(s.place.workspace);
    });
  }

  /** A framed page's word: where it is, or a mouse's back button in it. */
  private framed(e: MessageEvent): void {
    const d = e.data as { seamux?: unknown; path?: unknown; load?: unknown; y?: unknown } | null;
    if (d && typeof d === "object" && d.seamux === "y" && typeof d.y === "number") {
      const el = this.tabs.find((x) => x.el?.querySelector("iframe")?.contentWindow === e.source)?.el;
      if (el) this.ys.set(el, d.y);
      return;
    }
    if (!d || typeof d !== "object" || d.seamux !== "at") return;
    const t = this.tabs.find((x) => x.el?.querySelector("iframe")?.contentWindow === e.source);
    const f = t?.el?.querySelector("iframe");
    // A seamux page's frame, speaking from its own origin, of its own kind of page.
    const path = pagePath(d.path);
    if (!t || !f || t.web || t.shown || !path || e.origin !== new URL(f.src, location.href).origin) return;
    // The side column opens a link to another seamux page as its own tab:
    // tell the page (nav.js) so it hands those links over ({ seamux: "open" }).
    if (d.load === true) f.contentWindow?.postMessage({ seamux: "tabs" }, e.origin);
    const was = t.at;
    t.at = path;
    if (t.want && d.load === true) {
      const w = t.want;
      t.want = undefined;
      t.at = w.path;
      sendTo(f, w.path, w.y);
      return;
    }
    if (t.key !== this.active) return;
    const key = this.stopKey(t.key);
    // Loaded, or loaded again (a live reload): the same place, better known.
    if (d.load === true && (was === undefined || samePage(was, path))) this.nav.amend(key, path);
    else {
      if (typeof d.y === "number" && d.load !== true) this.nav.leave(key, d.y);
      this.record(t);
    }
    this.drawNav();
  }

  /** The column button: the side column away, or back, whatever it holds. */
  private toggleSide(): void {
    // No terminal to widen (a workspace before its first pane): nothing folds,
    // so nothing to change or remember.
    if (!this.body.classList.contains("with-chat")) return;
    const show = this.isFolded();
    if (this.active === WAKE) this.setWakeOpen(show);
    else {
      this.pageHidden = !show;
      this.fold();
    }
  }

  private step(by: number): void {
    if (!this.tabs.length) return;
    const i = Math.max(0, this.tabs.findIndex((t) => t.key === this.active));
    // Stepping to a tab means to see it: a hidden column comes back.
    this.pageHidden = false;
    this.select(this.tabs[(i + by + this.tabs.length) % this.tabs.length].key, true);
  }

  /** Show tab `key`. `hand`: the person picked it, so no new page jumps over it. */
  private select(key: string, hand = false): void {
    const t = this.tabs.find((x) => x.key === key);
    if (!t) return;
    if (key === WAKE && this.active && this.active !== WAKE) this.back = this.active;
    const g = groupOf(t.kind);
    if (g !== WAKE) this.lastIn.set(g, key);
    this.closeGroupMenu();
    this.active = key;
    this.byHand = hand;
    this.page = t.page ?? null;
    this.away = t.away ?? null;
    this.say.textContent = "";
    // A page that could not load (the server was down) tries again.
    if (t.el?.dataset.failed) {
      t.el.remove();
      t.el = null;
    }
    if (!t.el) this.build(t);
    for (const x of this.tabs) {
      if (!x.el) continue;
      const hide = x.key !== key;
      if (hide && !x.el.hidden) this.letGoLater(x.key, x.el);
      x.el.hidden = hide;
    }
    if (key === WAKE) {
      this.wakeDir = this.dir();
      this.wakeRoots = this.pageRoots();
      this.wakeView().showDir(this.wakeDir, this.wakeRoots);
    }
    this.record(t);
    this.drawNav();
    this.drawTabs();
    this.fold();
  }

  /** A workspace picked before its first tile came (a new one) has no
   *  directory yet: once a frame brings it, the Wake shown moves there. */
  private followDir(): void {
    if (this.active !== WAKE || !this.wake) return;
    const d = this.dir();
    const roots = this.pageRoots();
    if (!d) return;
    if (d === this.wakeDir) {
      // Only the pages changed: their roots join the rows, the view stays.
      if (roots.join("\n") === this.wakeRoots.join("\n")) return;
      this.wakeRoots = roots;
      this.wake.setAlso(d, roots);
      return;
    }
    this.wakeDir = d;
    this.wakeRoots = roots;
    this.wake.showDir(d, roots);
  }

  /** Where this workspace's open pages are filed in the Wake: a plan's or a
   *  review's root, an ask's cwd. A pane may work outside them. */
  private pageRoots(): string[] {
    const ws = this.workspace();
    return [...new Set(this.pages.filter((p) => p.ws === ws && p.root).map((p) => p.root))].sort();
  }

  /** The Dock's PR pill: the Wake (already shown for the workspace) on
   *  that group of its pull requests. */
  showPrs(group: string): void {
    // Asked for, the Wake shows: a column folded beside the terminal opens
    // for now. Unlike ⌘E, a pill does not change the kept choice.
    if (this.active === WAKE && this.isFolded()) {
      this.wakeOpen = true;
      this.fold();
    }
    // For this workspace's directory: a Wake still on the last workspace
    // keeps the focus until it moves here.
    this.wakeView().showPrs(group, this.dir());
  }

  private wakeView(): Wake {
    if (!this.wake) {
      const root = document.createElement("div");
      root.className = "sheet-wake";
      this.wake = new Wake(root, this);
      void this.wake.start();
      this.stack.append(root);
    }
    const t = this.tabs.find((x) => x.key === WAKE);
    if (t) t.el = this.wake.root;
    return this.wake;
  }

  /** Make a tab's content: the Wake, a framed page, or a file shown here. */
  private build(t: Tab): void {
    if (t.key === WAKE) {
      this.wakeView();
      return;
    }
    const box = document.createElement("div");
    box.className = "sheet-pane";
    t.el = box;
    this.stack.append(box);
    if (t.own) {
      box.classList.add("own");
      box.append(t.own);
      return;
    }
    if (t.web) return webBody(box, t.web, t.label, t.sandbox);
    if (t.shown) return fileBody(box, t.shown);
    // The page's own address, query and all (a lookout ?t=); the tab is its
    // bare path. Selecting a page that failed builds it again (see select).
    pageBody(box, t.want?.path ?? t.page?.path ?? t.key, t.key, t.label, () => this.select(t.key, true));
  }

  /** The icon says where the shown tab goes elsewhere. With the page side
   *  folded it is the pane, which has nowhere else to go, and the icon hides. */
  private drawAway(folded = this.body.classList.contains("page-folded")): void {
    const label = folded ? "" : awayLabel(this.away ?? pageAway(this.page));
    const hideAway = !label;
    const hideLookout = folded || !this.page?.path.startsWith("/review/");
    const changed = this.awayBtn.hidden !== hideAway || this.lookoutBtn.hidden !== hideLookout || this.awayBtn.title !== label;
    this.awayBtn.hidden = hideAway;
    this.lookoutBtn.hidden = hideLookout;
    this.awayBtn.title = label;
    this.awayBtn.setAttribute("aria-label", label);
    if (changed) this.chat.syncExtra();
  }

  private async elsewhere(): Promise<void> {
    // The Dock with no page up: the pane has nowhere else to go.
    if (this.body.classList.contains("page-folded")) return;
    const a = this.away ?? pageAway(this.page);
    if (!a) return;
    try {
      await openElsewhere(a);
    } catch (e) {
      this.say.textContent = String(e);
    }
  }
}

/** A tab's name and state, as its chip and its group's list show them. */
function tabWords(t: { label: string; state: string }): HTMLElement[] {
  const name = document.createElement("span");
  name.className = "sheet-tab-name";
  name.textContent = t.label;
  if (!t.state) return [name];
  const st = document.createElement("span");
  st.className = "sheet-tab-state";
  st.textContent = t.state;
  return [name, st];
}

/** The dot on a tab that waits on you (an ask); with several waiting, a
 *  badge with their number, so it is not said by colour alone. */
function needsYou(n = 1): HTMLElement {
  const dot = document.createElement("i");
  dot.className = "sheet-tab-dot" + (n > 1 ? " count" : "");
  if (n > 1) dot.textContent = String(n);
  dot.setAttribute("aria-label", n > 1 ? `${n} need you` : "needs you");
  return dot;
}

/** Where a page tab goes elsewhere: the page, beside its workspace. A plan's
 *  scenarios page goes nowhere else, since only this app holds its key. */
export function pageAway(p: { path: string; workspace?: string } | null): Away | null {
  if (!p || p.path.startsWith("/scenarios/")) return null;
  return { kind: "page", path: p.path, workspace: p.workspace };
}

/** The plan's tab: its page, over a chat's plan-before-render surface (a
 *  "flow:" key, chat_rail.ts), which shares its group. */
function planTab<T extends { kind: string; key: string }>(tabs: T[]): T | undefined {
  return tabs.find((t) => t.kind === "plan" && !t.key.startsWith("flow:")) ?? tabs.find((t) => t.kind === "plan");
}

/** A page path without its query or fragment: the tab it is. */
export function bareOf(path: string): string {
  return path.split("#")[0].split("?")[0];
}

function kindOf(path: string): string {
  return path.startsWith("/review/") ? "review" : path.startsWith("/ask/") ? "ask" : path.startsWith("/plan/") ? "plan"
    : path.startsWith("/scenarios/") ? "scenarios"
    : path.startsWith("/agent/") ? "agent" : path.startsWith("/run/") ? "run" : path.startsWith("/runs/") ? "agents" : "page";
}

/** Open the worktree `dir` is in, in VS Code; `say` gets an error to show. */
export async function openInVSCode(dir: string, say: (m: string) => void): Promise<void> {
  if (!dir) return say("this pane has no folder yet");
  try {
    const o = await invoke<{ folder: string; note: string | null }>("open_in_vscode", { dir });
    // Opened; the note says why it is not wearing its color, if it is not.
    say(o.note ? `Opened in VS Code · ${o.note}` : "");
  } catch (e) {
    say(String(e));
  }
}

/** The links framed pages hand over, for the frames in `stack`: the Dock's
 *  side column's, and the Bosun's (bosun_side.ts). */
export function framedLinks(stack: HTMLElement, say: (m: string) => void): void {
  // A page framed here asks for its GitHub links to open (lookout's
  // review page: the webview opens no windows). Only from a frame of this
  // column, at the intent server's origin, and only a github.com link.
  window.addEventListener("message", (e) => {
    const d = e.data as { lookout?: unknown; url?: unknown } | null;
    if (!d || typeof d !== "object" || d.lookout !== "open" || typeof d.url !== "string") return;
    if (!/^https:\/\/github\.com\//.test(d.url)) return;
    const f = [...stack.querySelectorAll("iframe")].find((x) => x.contentWindow === e.source);
    if (!f || e.origin !== new URL(f.src, location.href).origin) return;
    void invoke("open_url", { url: d.url }).catch((err) => say(String(err)));
  });
  // Any seamux page framed here hands over its other links (deep-plan's
  // plan page: its trace and proof): a frame of this column, and
  // openFramed takes it only from the intent server's origin.
  window.addEventListener("message", (e) => {
    const d = e.data as { seamux?: unknown } | null;
    if (!d || typeof d !== "object" || d.seamux !== "open") return;
    const f = [...stack.querySelectorAll("iframe")].find((x) => x.contentWindow === e.source);
    // A seamux page's frame only: a web tab is framed from the intent
    // origin too (/plan-evidence/), and its scripts are not the plan's.
    if (!f || !/^\/(plan|review|ask|agent|run|runs)\//.test(new URL(f.src, location.href).pathname)) return;
    void openFramed(d, e.origin);
  });
}

/** The Dock's own sheet, its side column, once the Dock has made it. */
let docked: Sheet | null = null;

/** The Dock says which sheet is its side column (dock.ts). */
export function setDockSheet(s: Sheet): void {
  docked = s;
}

/** What a link opens in: the Dock's side column, or the Bosun's. */
export type PageHost = Pick<Sheet, "show" | "openWeb" | "open" | "notice">;

/** The Bosun's own side column while the Bosun shows (bosun.ts), else null:
 *  a link followed there opens beside it, and the Dock stays where it is. */
let aside: (() => PageHost | null) | null = null;
export function setAside(f: () => PageHost | null): void {
  aside = f;
}

/** Say a failed open where links open now (Sheet.notice). */
export function noticeInDock(text: string): void {
  const a = aside?.();
  if (a) a.notice(text);
  else docked?.notice(text);
}

/** The workspace a link belongs to, without moving the Dock. */
export function peekPlace(target: { page?: string; file?: string }): string | undefined {
  return docked?.placeOfLink(target);
}

/** Where a link opens a page: beside the Bosun while it shows, else the
 *  Dock's side column (dockSheet). */
export function linkSheet(place: { workspace?: string; dir?: string }, target: { page?: string; file?: string } = {}): { sheet: PageHost; place: { workspace?: string; dir?: string } } | null {
  const a = aside?.();
  return a ? { sheet: a, place } : dockSheet(place, target);
}

/** The Dock's side column, in the workspace the
 *  link belongs to (linkroute.ts placeFor), else the one it came from, else
 *  the one the Dock shows. The Dock comes forward first (main.ts), and the
 *  Bosun's drop-down goes away. */
export function dockSheet(place: { workspace?: string; dir?: string }, target: { page?: string; file?: string } = {}): { sheet: Sheet; place: { workspace?: string; dir?: string } } | null {
  if (!docked) return null;
  // The Dock comes forward, and the Bosun's drop-down goes away (main.ts),
  // before the link opens: what opens is then in view and keeps the focus.
  window.dispatchEvent(new CustomEvent("seamux:show-dock"));
  // The link's own workspace, then the pane's it came from; else the Dock's.
  const own = docked.placeOfLink(target) ?? place.workspace;
  if (own) {
    docked.goTo(own);
    return { sheet: docked, place: { workspace: own } };
  }
  const here = docked.here();
  return { sheet: docked, place: here.workspace || here.dir ? here : place };
}
