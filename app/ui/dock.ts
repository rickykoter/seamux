// The Dock view, the app's default: the board (crew-board's page, served
// at /board) on the left, the chosen workspace's Claude terminal in the
// middle, and its Wake and open pages on the right.
//
// A row clicked in the board selects its workspace here (intent.js posts
// {crew: "select", ws} when framed); the board
// marks the workspace shown here ({crew: "selected", ws} back to it).
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { Decision } from "./decisions";
import { DiskAccessCard } from "./diskaccess";
import { MigrateBanner } from "./migrate";
import { UpdateCard } from "./updatecard";
import { answerHeld } from "./native";
import { Board } from "./board";
import { NewWorkspace } from "./newws";
import { sprite } from "./panecat";
import { ReclaimWizard } from "./reclaim";
import { ReclaimMany } from "./reclaim_many";
import { promptRenameWorkspace } from "./renamews";
import { setDockSheet, Sheet } from "./sheet";
import { splitter } from "./splitter";
import { Tray } from "./tray";

/** A sub-agent's transcript page or a run's page, as the board names them. */
const AGENT_PAGE = /^\/(agent|run)\/[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$|^\/runs\/[A-Za-z0-9_-]+$/;
import { say, setLevel, setResume, type Levels } from "./tuck";
import { needsPerson, type Frame as WallFrame, type Tile } from "./tiles";


export class DockView {
  private board = document.createElement("div");
  /** The board itself, drawn in this page (board.ts). */
  private boardView = new Board();
  /** The workspace ⌘. jumped to, while it is still the one shown: the board
   *  opens its card for the visit without keeping that as a choice. */
  private peek = "";
  /** Each workspace's priority from the turn-end judgments (views:frame). */
  private priority: Record<string, number> = {};
  private note = document.createElement("p");
  private sheet = new Sheet();
  /** The workspace shown; "" until one is picked or a default is found. */
  private ws = "";
  private tiles: Tile[] = [];
  private decisions: Decision[] = [];
  /** Muted and tucked workspaces, for the board's ⋯ menu (its Undo). */
  private levels: Levels = {};
  private empty = document.createElement("p");
  /** The New workspace form, opened from the bar above the board (or ⌘N). */
  private newws = new NewWorkspace();
  /** The board's reclaim chip, asked here rather than in a terminal. */
  private reclaim = new ReclaimWizard();
  /** The merged shelf's Reclaim…: every landed worktree at once. */
  private reclaims = new ReclaimMany(this.reclaim);
  /** tmux sessions that stopped with their server, asked at launch. */
  private migrate = new MigrateBanner();
  /** Full Disk Access, asked once at launch (disk_access.rs). */
  private fda = new DiskAccessCard();
  /** A Claude Code update: offered, then sessions moved onto it (update_watch.rs). */
  private update = new UpdateCard();
  /** The shelf's sprites, opened by a click on the board's shelf. */
  private tray = new Tray();
  /** A workspace just made here, and until when it is kept while the
   *  frames catch up (it is not in them for a second or two). */
  private fresh: { ws: string; until: number } | null = null;

  constructor(root: HTMLElement) {
    root.classList.add("dockview");
    this.board.className = "dock-board";
    this.note.className = "note";
    this.note.hidden = true;
    // The board's band, one with the pane's and the side column's headers:
    // the board's headline and tally, its fold-all, and New workspace.
    const band = document.createElement("div");
    band.className = "dock-band";
    const add = document.createElement("button");
    add.type = "button";
    add.className = "dock-new";
    add.title = "New worktree and workspace, with Claude running (⌘N)";
    // Its name when Touch shows only the "+" (newws.css).
    add.setAttribute("aria-label", "New workspace");
    const plus = document.createElementNS("http://www.w3.org/2000/svg", "svg");
    plus.setAttribute("viewBox", "0 0 10 10");
    const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
    path.setAttribute("d", "M5 1.5v7M1.5 5h7");
    plus.append(path);
    const label = document.createElement("span");
    label.textContent = "New";
    add.append(plus, label);
    add.addEventListener("click", () => void this.newws.open());
    const head = document.createElement("div");
    head.className = "dock-band-head";
    const fold = document.createElement("button");
    fold.type = "button";
    fold.className = "dock-fold";
    fold.hidden = true;
    fold.addEventListener("click", () => this.boardView.foldAll());
    band.append(head, fold, add);
    this.boardView.onSummary = (s) => {
      const need = document.createElement("span");
      need.className = s.on ? "dock-need on" : "dock-need";
      need.textContent = s.need;
      const tally = s.tally.map((t) => {
        const e = document.createElement("span");
        e.className = `dock-tl ${t.kind}`;
        // The count and its word apart: where the band is short (Touch), the
        // word steps aside and the dot and count stay, never cut mid-word.
        const m = /^(\d+)\s+(.+)$/.exec(t.text);
        if (m) {
          const n = document.createElement("b");
          n.textContent = m[1];
          const w = document.createElement("span");
          w.className = "dock-tl-w";
          w.textContent = ` ${m[2]}`;
          e.append(n, w);
        } else e.textContent = t.text;
        e.title = t.title || t.text;
        e.setAttribute("aria-label", t.text);
        return e;
      });
      head.replaceChildren(need, ...tally);
      fold.hidden = !s.fold;
      const word = s.fold === "expand" ? "Expand all" : "Collapse all";
      fold.dataset.mode = s.fold ?? "";
      fold.title = word;
      fold.setAttribute("aria-label", word);
    };
    this.board.append(band, this.fda.el, this.update.el, this.migrate.el, this.note, this.tray.el);
    // A sprite picked in the Tray: the board's shelf shows it too.
    sprite.listen(() => this.tell());
    this.newws.onMade = (ws) => {
      this.fresh = { ws, until: Date.now() + 20_000 };
      this.sheet.leaveFull();
      this.select(ws);
      // Its band sweeps in once, when its colour first arrives.
      this.sheet.sweepFor(ws);
    };
    const grip = document.createElement("div");
    grip.className = "dock-grip";
    this.empty.className = "dock-empty";
    this.empty.textContent = "Pick a workspace in the Dock: its terminal and its Wake open here.";
    root.append(this.board, grip, this.sheet.el, this.empty);
    splitter(grip, {
      zone: "dock-board",
      axis: "x",
      from: (x) => x,
      min: 240,
      max: 720,
      initial: 340,
      step: 16,
      apply: (v) => root.style.setProperty("--board-w", `${Math.round(v)}px`),
      label: "Resize the Dock",
      measure: () => this.board.getBoundingClientRect().width,
    });
    this.sheet.onPlace = (ws) => this.select(ws);
    // A link in the Dock's terminal opens its page here, beside it.
    setDockSheet(this.sheet);
    // A reclaimed workspace is gone: show another.
    // "Sort it out with Claude": show its new pane.
    this.reclaim.onClaude = (ws, pane) => {
      this.reclaims.close();
      this.select(ws, "any", pane);
    };
    this.reclaim.onReclaimed = this.reclaims.onReclaimed = (ws) => {
      if (this.ws !== ws) return;
      this.ws = "";
      this.fallback();
    };
    this.board.append(this.boardView.el);
    this.boardView.onMessage = (msg) => {
      const d = msg as { crew?: string; ws?: unknown; show?: unknown; pane?: unknown } | null;
      // The board's server is about to open a link outside the app (a PR,
      // its checks, VS Code): let that app keep the focus (shell.rs).
      if (d?.crew === "away") void invoke("focus_away").catch(() => {});
      // A pane row names its pane: the sheet shows that pane's terminal.
      if (d?.crew === "select" && typeof d.ws === "string" && d.ws) {
        this.select(d.ws, typeof d.show === "string" ? d.show : "any", typeof d.pane === "string" ? d.pane : "");
      }
      // A PR pill: that workspace's Wake, on the pill's group of its PRs.
      const pg = d as { group?: unknown } | null;
      if (d?.crew === "prs" && typeof d.ws === "string" && d.ws) {
        this.select(d.ws, "wake");
        this.sheet.showPrs(typeof pg?.group === "string" ? pg.group : "");
      }
      // The board's ⋯ menu: mute, snooze, tuck away, park or bring back, as
      // the views do. A snooze carries its end (ms since the epoch).
      const t = d as { level?: unknown; name?: unknown; until?: unknown } | null;
      const until = typeof t?.until === "number" && Number.isFinite(t.until) ? t.until : undefined;
      const lvl = t?.level === "snooze" ? (until ? "snooze" : null) : t?.level === "mute" || t?.level === "tuck" || t?.level === "park" || t?.level === "none" ? t.level : null;
      if (d?.crew === "tuck" && typeof d.ws === "string" && d.ws && lvl) {
        void setLevel(d.ws, typeof t?.name === "string" ? t.name : d.ws, lvl, this.levels[d.ws], until);
      }
      // The board's ⋯ colour row: the worktree wears that palette colour
      // (crew-color set, as /color in a chat), on the board, here and in
      // VS Code. The next frame draws it.
      const c = d as { color?: unknown; name?: unknown } | null;
      if (d?.crew === "color" && typeof d.ws === "string" && d.ws && typeof c?.color === "string" && /^[A-Za-z]+$/.test(c.color)) {
        const tile = this.tiles.find((x) => x.workspace === d.ws && (x.cwd || x.root));
        const nm = typeof c.name === "string" ? c.name : d.ws;
        if (!tile) say(`Couldn't recolour ${nm}: no pane works in its folder`, undefined, true);
        else {
          void invoke("chat_color", { cwd: tile.cwd || tile.root, name: c.color }).then(
            () => say(`${nm} is ${c.color} now`),
            (err) => say(`${nm} kept its colour: ${String(err)}`, undefined, true),
          );
        }
      }
      // The board's ⋯ Rename item: sets the workspace's sticky custom_title.
      const rn = d as { name?: unknown } | null;
      if (d?.crew === "rename" && typeof d.ws === "string" && d.ws) {
        const cur = typeof rn?.name === "string" && rn.name ? rn.name : (this.tiles.find((x) => x.workspace === d.ws)?.workspace_title || "");
        void promptRenameWorkspace(d.ws, cur);
      }
      // The board's "Resume when the limit resets" (its ⋯ menu) and the armed chip's disarm.
      const u = d as { on?: unknown; name?: unknown } | null;
      if (d?.crew === "resume" && typeof d.ws === "string" && d.ws && typeof u?.on === "boolean") {
        void setResume(d.ws, typeof u.name === "string" ? u.name : d.ws, u.on);
      }
      // A sub-agent or run row: its page in the Sheet, beside that
      // workspace's terminal; All agents and +N more: the session's page.
      // Only an /agent/, /run/ or /runs/ path is opened; the intent server
      // serves it only for an agent an adapter listed.
      const g = d as { path?: unknown; title?: unknown } | null;
      if (d?.crew === "page" && typeof d.ws === "string" && d.ws && typeof g?.path === "string" && AGENT_PAGE.test(g.path)) {
        const ws = d.ws;
        this.select(ws);
        void this.sheet.open({ path: g.path, title: typeof g.title === "string" && g.title ? g.title : "Agent", workspace: ws });
      }
      // A held command's run held, copy held or dismiss held (ADR 0094):
      // that pane forward, then its own banner answers, from the record it
      // reads again. The message names the pane and the record's time only.
      const h = d as { act?: unknown; at?: unknown } | null;
      if (d?.crew === "held" && typeof d.ws === "string" && d.ws && typeof d.pane === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(d.pane) &&
          (h?.act === "run" || h?.act === "copy" || h?.act === "dismiss") && typeof h.at === "number" && Number.isFinite(h.at)) {
        const pane = d.pane, act = h.act, at = h.at;
        this.select(d.ws, "any", pane);
        void answerHeld(pane, act, at).then((r) => {
          if (r === null) say("Couldn't open that pane to answer: answer from its banner", undefined, true);
        });
      }
      // Dismiss in the board's unanswered section: those records go, by pane
      // and time, with no pane brought forward (nothing is run or allowed).
      const lg = d as { holds?: unknown } | null;
      if (d?.crew === "letgo" && Array.isArray(lg?.holds)) void this.letGo(lg.holds);
      // A landing's chip (land_watch.rs): approve, skip or retry through the
      // app, for the workspace's worktree; log opens the change in Lookout.
      const l = d as { act?: unknown; merge?: unknown; recipe?: unknown; cwd?: unknown } | null;
      if (d?.crew === "land" && typeof d.ws === "string" && d.ws && typeof l?.merge === "string" && /^[0-9a-f]{40}$/.test(l.merge) &&
          typeof l.recipe === "string" && /^[A-Za-z0-9._@/-]{1,120}$/.test(l.recipe) && ["approve", "skip", "retry", "log", "dismiss"].includes(String(l?.act))) {
        // The workspace's worktree, as the board read the landing from it; a
        // pane's own folder only when the board sent none. land_act checks
        // it is in the merge's repo.
        const sent = typeof l.cwd === "string" && l.cwd.startsWith("/") ? l.cwd : "";
        const cwd = sent || (this.tiles.find((t) => t.workspace === d.ws && t.cwd)?.cwd ?? "");
        const merge = l.merge, recipe = l.recipe, act = String(l.act);
        if (act === "log") window.dispatchEvent(new CustomEvent("seamux:land-open", { detail: { cwd, merge, recipe } }));
        else if (!cwd) say("Couldn't find that workspace's folder", undefined, true);
        else void invoke<string>("land_act", { cwd, merge, recipe, act }).then((m) => say(m), (err) => say(`Couldn't: ${err}`, undefined, true));
      }
      // The board's diff chip: the app makes the review, then shows that
      // workspace with the review beside its terminal.
      const dn = d as { name?: unknown } | null;
      if (d?.crew === "diff" && typeof d.ws === "string" && d.ws) void this.openDiff(d.ws, typeof dn?.name === "string" ? dn.name : d.ws);
      // The board's reclaim chip: what would go, and a yes, in the wizard.
      const r = d as { name?: unknown } | null;
      if (d?.crew === "reclaim" && typeof d.ws === "string" && d.ws) this.reclaim.open(d.ws, typeof r?.name === "string" ? r.name : d.ws);
      // The merged shelf's button: all of them, in one window.
      if (d?.crew === "reclaims") void this.reclaims.open();
      // The board's shelf: its Tray, just under the shelf's 30px.
      if (d?.crew === "sprites") {
        // Above the shelf, which sits at the foot of the board's column.
        const shelf = this.boardView.shelfRect();
        const col = this.board.getBoundingClientRect();
        this.tray.toggle(shelf ? col.bottom - shelf.top + 6 : 40);
      }
      // The board's click handler is installed (its first push): mark ours.
      if (d?.crew === "ready") this.tell();
    };
    this.draw();
  }

  async start(): Promise<void> {
    void this.fda.start();
    void this.update.start();
    void this.migrate.start();
    await this.sheet.start();
    await listen<WallFrame>("wall:frame", (e) => {
      this.tiles = e.payload.tiles;
      this.fallback();
    });
    await listen<{ decisions?: Decision[]; levels?: Levels; priority?: Record<string, number> }>("views:frame", (e) => {
      this.decisions = e.payload.decisions ?? [];
      this.levels = e.payload.levels ?? {};
      this.priority = e.payload.priority ?? {};
      this.fallback();
    });
    const [w, v] = await Promise.all([invoke<WallFrame | null>("wall_frame"), invoke<{ decisions?: Decision[]; levels?: Levels; priority?: Record<string, number> } | null>("views_frame")]);
    if (w) this.tiles = w.tiles;
    if (v?.decisions) this.decisions = v.decisions;
    // The levels too: until the first views:frame, a tucked workspace
    // would look live and the fallback could pick it.
    if (v?.levels) this.levels = v.levels;
    if (v?.priority) this.priority = v.priority;
    this.fallback();
    await this.boardView.start();
  }

  /** ⌘.: the next workspace that needs the person, after the one shown,
   *  wrapping. Asked first (a question, a pane waiting on you), then a
   *  command that died, then an agent working for over ten minutes, then a
   *  failed check. Within each, the higher priority first (the turn-end
   *  judgment's, from views:frame), then the oldest. False when none needs you. */
  nextAttention(): boolean {
    const now = Date.now();
    const agents = this.tiles.filter((t) => t.agent && t.state !== "ended");
    const pri = (ws: string) => this.priority[ws] ?? 0;
    const byAge = <T extends { ws: string; since: number }>(xs: T[]) => [...xs].sort((a, b) => pri(b.ws) - pri(a.ws) || a.since - b.since);
    const asked = [
      ...this.decisions.filter((d) => d.kind === "question" || d.kind === "asked"),
      ...agents.filter(needsPerson).map((t) => ({ ws: t.workspace, since: t.since })),
    ];
    const died = this.tiles.filter((t) => t.exited && !t.running).map((t) => ({ ws: t.workspace, since: t.exited!.at }));
    const silent = agents.filter((t) => t.state === "working" && now - t.since > 10 * 60_000).map((t) => ({ ws: t.workspace, since: t.since }));
    const failed = this.decisions.filter((d) => d.kind === "gate" && d.checks.some((c) => c.status === "fail" || c.status === "lost"));
    const order: string[] = [];
    for (const group of [asked, died, silent, failed])
      for (const x of byAge(group)) if (x.ws && !order.includes(x.ws) && this.tiles.some((t) => t.workspace === x.ws)) order.push(x.ws);
    if (!order.length) return false;
    const next = order[(order.indexOf(this.ws) + 1) % order.length];
    this.sheet.leaveFull();
    this.select(next, "any", "", true);
    return true;
  }

  /** The tab was selected: keys go to the shown pane's terminal (main.ts). */
  focusMain(): boolean {
    return this.sheet.focusMain();
  }

  /** A click on a notification: show its workspace and pane. */

  jump(ws: string, pane: string): void {
    // To see that pane: a full-screen Wake would cover it.
    this.sheet.leaveFull();
    if (ws) this.select(ws, "any", pane);
  }

  /** Another view (Voyages) opens an intent-server page in the side
   *  column, beside the terminal working in `dir`. */
  openPage(p: { path: string; title: string; dir: string }): void {
    this.sheet.leaveFull();
    void this.sheet.open({ path: p.path, title: p.title, dir: p.dir });
  }

  /** Another view opens a local web page (a chart's studio) in the side column. */
  openWeb(url: string, dir: string): void {
    this.sheet.leaveFull();
    this.sheet.openWeb(url, { dir });
  }

  /** ⌘[ and ⌘]: back and forward in the side column. */
  travel(by: 1 | -1): void {
    this.sheet.travel(by);
  }

  /** Called when the tab is shown (and on every summon): the board is the
   *  hub's (hub:board), so nothing loads again. */
  shown(): void {}

  /** Until one is shown: the one waiting longest on you, else an agent at work. */
  private fallback(): void {
    // What is shown stays while its workspace lives, picked or not: choosing
    // again on every frame flips between whichever is waiting or working now.
    if (this.ws && this.tiles.some((t) => t.workspace === this.ws)) return;
    // One just made here stays while the frames catch up to it.
    if (this.fresh && this.fresh.ws === this.ws && Date.now() < this.fresh.until) return;
    this.fresh = null;
    const waiting = this.decisions.filter((d) => d.kind === "question" || d.kind === "asked").map((d) => d.ws);
    const agents = this.tiles.filter((t) => t.agent && t.state !== "ended");
    const order = [
      ...waiting,
      ...agents.filter(needsPerson).map((t) => t.workspace),
      ...agents.filter((t) => t.state === "working").map((t) => t.workspace),
      ...agents.map((t) => t.workspace),
    ];
    // Never a tucked one: a restore brings tucked panes back hidden. One
    // the banner just restarted counts as tucked until the views frame has
    // a level for it (its tile can come first).
    const tucked = (w: string) => this.levels[w] === "tuck" || (this.levels[w] === undefined && this.migrate.restartedTucked(w));
    const ws = order.find((w) => !tucked(w) && this.tiles.some((t) => t.workspace === w)) ?? "";
    if (ws && ws !== this.ws) this.show(ws);
    else if (!ws) this.draw();
  }

  /** The person went to `ws`. `peek`: ⌘. chose it, so the board opens its
   *  card only for the visit. */
  private select(ws: string, show = "any", pane = "", peek = false): void {
    // Going there is seeing it: ⌘. stops offering a command that ended.
    if (this.tiles.some((t) => t.workspace === ws && t.exited)) void invoke("wall_heard", { workspace: ws }).catch(() => {});
    this.show(ws, show, pane, peek);
  }

  /** Show `ws`, whoever chose it. */
  private show(ws: string, show = "any", pane = "", peek = false): void {
    this.peek = peek ? ws : "";
    this.ws = ws;
    this.sheet.focusWorkspace(ws, show, pane);
    this.draw();
    this.tell();
  }

  /** The board marks the workspace shown here, learns what the app does
   *  itself (its reclaim chip then asks here, not in a terminal, and its
   *  shelf opens the Tray), and shows the sprite chosen here.
   *  `peek`: ⌘. brought it here, so its card opens for the visit only. */
  private tell(): void {
    const peek = !!this.peek && this.peek === this.ws;
    this.boardView.tell({ crew: "selected", ws: this.ws, can: ["reclaim", "reclaims", "sprites", "agents", "prs", "held", "letgo", "land", "diff", "color", "rename"], peek, sprite: sprite.get() });
  }

  /** Clear held commands nobody answered. One that is gone or newer than the
   *  one the board drew is left alone, and counted in what is said. */
  private async letGo(holds: unknown[]): Promise<void> {
    const ok = (holds as { pane?: unknown; at?: unknown }[]).filter((h): h is { pane: string; at: number } =>
      typeof h?.pane === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(h.pane) && typeof h.at === "number" && Number.isFinite(h.at));
    const went = await Promise.all(ok.map((h) => invoke<boolean>("held_act", { surface: h.pane, at: h.at, act: "dismiss" }).catch(() => false)));
    const n = went.filter(Boolean).length, kept = ok.length - n;
    const cmds = (k: number): string => `${k} held command${k === 1 ? "" : "s"}`;
    if (n) say(`Dismissed ${cmds(n)}${kept ? `; ${kept} changed since and stayed` : ""}`);
    else say(`Couldn't dismiss ${cmds(kept)}: look again`, undefined, true);
    // A button pressed for one that stayed is live again.
    if (kept) this.boardView.redraw();
  }

  /** The board's diff chip (its can list says diff): a lookout
   *  review of the workspace's own folder, made through crew-board
   *  (diff_app.rs), opened in the side column with the workspace in front.
   *  Says why when there is no review. */
  private async openDiff(ws: string, name: string): Promise<void> {
    say(`Reviewing ${name}…`);
    try {
      const id = await invoke<string>("board_diff", { ws });
      this.select(ws);
      await this.sheet.open({ path: `/review/${id}`, title: `${name} review`, workspace: ws });
    } catch (err) {
      say(`Couldn't review ${name}: ${err}`, undefined, true);
    }
  }

  private draw(): void {
    this.sheet.el.hidden = !this.ws;
    this.empty.hidden = !!this.ws;
  }
}
