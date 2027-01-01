// A chat pane's phase rail, above its feed, and the Sheet's page tab
// following the phase. chat_flow.ts works out the phases from the chat
// (ChatView.onState) and the workspace's slice of views:frame; this draws the
// rail and asks the Sheet (sheet.ts follow) to show the phase's page: a
// plugin's /plan or /review page, or a surface chat_phase.ts draws. The
// follow yields to a tab the person picked and never moves focus.
import { invoke, listen } from "./chat_transport";
import type { Chat } from "./chat_model";
import type { ChatView } from "./chat";
import type { Sheet } from "./sheet";
import type { Tile } from "./tiles";
import type { FamilyBrief } from "./family";
import { draftOf, flowOf, quickOf, railNote, remember, spikeOf, targetFor, type Flow, type Phase, type Target, type WsView } from "./chat_flow";
import { DraftSurface, QuickSurface, ShipSurface, SpikeSurface } from "./chat_phase";
import { ChatCards } from "./chat_cards";
import "./chat_flow.css";

/** How long the rail waits after a chat change before it reads the chat
 *  again, while events keep coming. */
const SETTLE_MS = 250;

/** views.rs's briefs, as views:frame carries them. */
type PlanBrief = { ws: string; slug: string; phase: string; done: number; total: number; n: number; open: boolean; touched: number };
type ReviewBrief = { ws: string; id: string; open: number; addressed: number; since: number };
type PrBrief = { n: string; state: string; ci: string };
type Views = { plans?: PlanBrief[]; reviews?: ReviewBrief[]; pr?: Record<string, PrBrief>; families?: FamilyBrief[] };

const NAMES: Record<Phase, string> = { plan: "Plan", build: "Build", review: "Review", ship: "Ship" };
/** The Sheet's tabs for the surfaces the app draws: the plan before render,
 *  a spike, a quick fix, and Ship. */
const DRAFT_KEY = "flow:draft";
const KEYS = { draft: DRAFT_KEY, spike: "flow:spike", quick: "flow:quick", ship: "flow:ship" } as const;
type Own = keyof typeof KEYS;
/** Each surface's tab: its kind (the Sheet's group) and its label. */
const TABS: Record<Own, [kind: string, label: string]> = {
  draft: ["plan", "draft"], spike: ["flow", "spike"], quick: ["flow", "quick fix"], ship: ["flow", "ship"],
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** The Sheet's tab key for a target, or "" when no surface for it is drawn yet. */
function keyOf(t: Target | null): string {
  if (!t) return "";
  if (t.kind === "page") return t.path;
  return KEYS[t.kind];
}

/** The surface a tab key names, or null for a page. */
function ownOf(key: string | undefined): Own | null {
  for (const k of Object.keys(KEYS) as Own[]) if (KEYS[k] === key) return k;
  return null;
}

class ChatFlow {
  private view: ChatView | null = null;
  private sheet: Sheet | null = null;
  private tile: Tile | undefined;
  private chat: Chat | null = null;
  private surface = "";
  private views: Views = {};
  private rail = el("nav", "chat-rail");
  private railSig = "";
  /** The phases each chat pane's rail has shown, by surface and session. */
  private seen = new Map<string, Set<Phase>>();
  /** The page each chat pane last followed to, by surface and session. */
  private went = new Map<string, string>();
  /** The key both remember by: a new conversation in the same pane (another
   *  session id) starts its rail and its follow afresh. */
  private mem(): string {
    return `${this.surface}\n${this.chat?.session ?? ""}`;
  }
  private draft = new DraftSurface();
  private spike = new SpikeSurface((t) => this.view?.draft(t));
  private quick = new QuickSurface((t) => this.view?.draft(t));
  private ship = new ShipSurface();
  private started = false;
  /** The chat's last event seq the rail read, a pass waiting, and the pane it last drew. */
  private seq = "";
  private later = 0;
  private drawn = "";

  constructor() {
    this.rail.setAttribute("aria-label", "The session's phases");
    this.rail.hidden = true;
  }

  /** The chat view (native.ts makes one, and reuses it for every chat pane). */
  attach(v: ChatView): void {
    this.view = v;
    v.top.append(this.rail);
    const cards = new ChatCards({
      draft: (text) => v.draft(text),
      openPage: (path, title) => {
        if (this.sheet && this.tile) void this.sheet.open({ path, title, workspace: this.tile.workspace });
      },
      openWeb: (url) => {
        if (this.sheet && this.tile) this.sheet.openWeb(url, { workspace: this.tile.workspace });
      },
      cwd: () => this.chat?.cwd ?? "",
      note: (m) => v.onNote(m),
      items: () => v.items(),
      whole: () => v.whole(),
      jumped: () => v.jumped(),
    });
    v.decorate = (it, node) => cards.decorate(it, node);
    v.hasOutCard = (it) => cards.hasCard(it);
    v.outCard = (it) => cards.card(it);
    v.outCardVisible = (it) => cards.cardVisible(it);
    v.chartCard = (id, key) => cards.chartFor(id, key);
    const pass = () => {
      // The newest mention of each chart draws its card whole.
      if (this.chat) cards.settle(this.chat.items, `${this.surface}\n${this.seq}`);
      this.update();
    };
    v.onState = (c, surface) => {
      // A chat swapping in is drawn hidden: the rail keeps the outgoing
      // chat's steps until it shows (ChatView.reveal calls again).
      if (v.holding()) return;
      // It comes at the end of every flush (every 100 ms while text streams):
      // nothing new, nothing to do; else at most one pass per SETTLE_MS.
      // The rail reads the chat's items and its cwd (a hand-over or a hello
      // can move state without an event, but nothing the rail reads).
      const mark = `${c.last}\n${c.cwd}`;
      const same = c === this.chat && surface === this.surface && mark === this.seq;
      this.chat = c;
      this.surface = surface;
      this.seq = mark;
      if (same) return;
      // Another chat now shown: its rail at once, in the frame it appears.
      if (this.drawn !== surface) {
        this.drawn = surface;
        clearTimeout(this.later);
        this.later = 0;
        return pass();
      }
      if (this.later) return;
      this.later = window.setTimeout(() => {
        this.later = 0;
        pass();
      }, SETTLE_MS);
    };
    this.start();
  }

  /** The Sheet shows `tile` (a chat pane), or no chat (undefined). */
  place(sheet: Sheet, tile: Tile | undefined): void {
    this.sheet = sheet;
    this.tile = tile;
    this.update();
  }

  /** The Sheet started its tabs afresh (Sheet.reset): the phase pages
   *  followed went with them, so each pane follows its phase again. */
  forget(): void {
    this.went.clear();
  }

  private start(): void {
    if (this.started) return;
    this.started = true;
    void listen<Views>("views:frame", (e) => {
      this.views = e.payload ?? {};
      this.update();
    });
    void invoke<Views | null>("views_frame").then((v) => {
      if (v) this.views = v;
      this.update();
    }, () => {});
  }

  /** The workspace's slice of views:frame: its plan (the one this pane owns
   *  first), its reviews, its PR, and its family role. */
  private ws(t: Tile): WsView {
    const plans = (this.views.plans ?? []).filter((p) => p.ws === t.workspace);
    const p = plans.find((x) => x.slug === t.owner) ?? plans[0] ?? null;
    const reviews = (this.views.reviews ?? []).filter((r) => r.ws === t.workspace).map((r) => ({ id: r.id, open: r.open, addressed: r.addressed, since: r.since }));
    const pr = this.views.pr?.[t.workspace] ?? null;
    let family: WsView["family"] = "";
    if (p) {
      for (const f of this.views.families ?? []) {
        if (f.parent === p.slug) family = "parent";
        else if (f.members.some((m) => m.slug === p.slug)) family = "child";
      }
    }
    return { plan: p ? { slug: p.slug, phase: p.phase, n: p.n, open: p.open, done: p.done, total: p.total } : null, reviews, pr, family };
  }

  private update(): void {
    // A chat swapping in is still hidden: the rail changes when it shows.
    if (this.view?.holding()) return;
    const t = this.tile;
    const c = this.chat;
    if (!t || !c || !this.surface || t.surface !== this.surface) {
      this.rail.hidden = true;
      this.view?.el.classList.remove("has-top");
      // Shown again, the rail draws afresh.
      this.railSig = "";
      return;
    }
    const ws = this.ws(t);
    const f = flowOf(c, ws, this.seen.get(this.mem()));
    this.seen.set(this.mem(), remember(this.seen.get(this.mem()) ?? new Set(), f));
    const d = f.kind === "plan" ? draftOf(c) : null;
    this.drawRail(f, ws, d);
    // The surfaces this pane shows or is about to: drawn from the chat now.
    // Only these: each reads the whole chat, and Ship runs deep-plan ship.
    const now = new Set([ownOf(keyOf(f.target)), ownOf(this.went.get(this.mem()))]);
    for (const k of now) if (k) this.fill(k, c, ws, d);
    this.follow(f.target);
  }

  /** Draw surface `k` from the chat and the workspace. */
  private fill(k: Own, c: Chat, ws: WsView, d: ReturnType<typeof draftOf> | null): void {
    if (k === "draft") this.draft.update(d ?? draftOf(c));
    else if (k === "spike") this.spike.update(spikeOf(c));
    else if (k === "quick") this.quick.update(quickOf(c));
    else this.ship.update(ws.pr, c.cwd);
  }

  private elOf(k: Own): HTMLElement {
    return k === "draft" ? this.draft.el : k === "spike" ? this.spike.el : k === "quick" ? this.quick.el : this.ship.el;
  }

  /** The surface's tab in the Sheet, made once. */
  private tab(sheet: Sheet, k: Own): void {
    const [kind, label] = TABS[k];
    sheet.surface(KEYS[k], kind, label, this.elOf(k));
  }

  /** Show the phase's page when the phase moved to another one. */
  private follow(target: Target | null): void {
    const sheet = this.sheet;
    const key = keyOf(target);
    // Sheet.reset (forget) is the only way a followed surface's tab goes.
    if (!sheet || !key || this.went.get(this.mem()) === key) return;
    const own = ownOf(key);
    if (own) this.tab(sheet, own);
    // No tab for it yet (views:frame has not brought the page): next time.
    if (sheet.follow(key)) this.went.set(this.mem(), key);
  }

  private drawRail(f: Flow, ws: WsView, d: ReturnType<typeof draftOf> | null): void {
    const note = railNote(f, ws, d);
    // The steps' targets are in it: one rail serves every chat pane, and
    // two panes at the same phase open different pages.
    const targets = f.entered.map((p) => targetFor(p, f, ws));
    const sig = JSON.stringify([this.surface, f.entered, f.now, note, targets]);
    if (sig === this.railSig) return;
    this.railSig = sig;
    this.rail.hidden = !f.entered.length;
    this.view?.el.classList.toggle("has-top", !this.rail.hidden);
    if (this.rail.hidden) {
      this.rail.replaceChildren();
      return;
    }
    const steps: Node[] = [];
    // Only the phases this session entered: a step ahead is not drawn.
    for (const p of f.entered) {
      if (steps.length) steps.push(el("span", "chat-rail-ln"));
      const at = f.now ? f.entered.indexOf(f.now) : -1;
      const cls = p === f.now ? "now" : at >= 0 && f.entered.indexOf(p) > at ? "left" : "done";
      const b = el("button", `chat-rail-st ${cls}`);
      b.type = "button";
      b.append(el("i"), document.createTextNode(NAMES[p]));
      if (p === f.now) b.setAttribute("aria-current", "step");
      const target = targetFor(p, f, ws);
      b.disabled = !target;
      b.title = target ? `Show ${NAMES[p]}'s page` : `${NAMES[p]} has no page yet`;
      b.addEventListener("click", () => target && this.open(target));
      steps.push(b);
    }
    const n = el("span", "chat-rail-note", note);
    n.title = note;
    this.rail.replaceChildren(...steps, el("span", "chat-rail-sp"), n);
  }

  /** A rail step the person clicked: its page, as theirs. */
  private open(target: Target): void {
    const sheet = this.sheet;
    const t = this.tile;
    if (!sheet || !t) return;
    if (target.kind === "page") {
      void sheet.open({ path: target.path, title: target.path.split("/").pop() ?? target.path, workspace: t.workspace });
      return;
    }
    if (this.chat) this.fill(target.kind, this.chat, this.ws(t), null);
    this.tab(sheet, target.kind);
    sheet.follow(KEYS[target.kind], true);
  }
}

/** The one controller: native.ts attaches the chat view, sheet.ts places it. */
export const chatFlow = new ChatFlow();
