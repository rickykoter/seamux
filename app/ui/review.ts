import { invoke } from "@tauri-apps/api/core";
import { follow, openers } from "./openers";
import { openAsk } from "./bosun_ask";
import { reviewAsk, type AskContext } from "./bosun_model";
import { listen } from "@tauri-apps/api/event";
import { NavBar, moveFrame, sendTo } from "./navbar";
import { NavStack, pagePath, samePage, type Stop } from "./navstack";
import { asksShip, chipFor, landPanel, mergePanel, prPanel, railEl, readLandings, stageFor, stagesOf, type Landing, type PrRow, type ShipMerged, type ShipView, type Stage, type WatchStopped } from "./release";
import { isWindowHidden, onActivity, onShown } from "./seen";
import { formatCommentPreview, formatReviewBodyPreview, type PostPreviewItem } from "./post_format";

// A job as review_app.rs serves it.
/** What review_app's orphan() refusal says: an agent from the last session still runs there. */
const ORPHAN = "may still be working in its worktree";

type Job = {
  id: string;
  input: string;
  repo: string;
  branch: string;
  /** The one commit it is of, or "". */
  commit?: string;
  pr: number | null;
  base: string;
  cross: boolean;
  depth: string;
  model: string;
  /** "agent" (or "", from before panels) or "panel". */
  reviewer: string;
  status: string;
  detail: string;
  review_id: string;
  session: string;
  started: number;
  stage_at: number;
  activity: string;
  busy: string;
  log: string[];
  open: Record<string, number>;
  ahead: number;
  dirty: boolean;
  /** Files with uncommitted edits. */
  changed: number;
  pushed: boolean;
  posted: string;
};
/** A review's pull request, as review.rs gh_summary reads its record. */
type GhSummary = { repo: string; pr: number; url: string; state: string; draft: boolean; behind: number | null; pass: number; fail: number; pending: number; stale: number; unposted: number };
/** A lookout review opened from a terminal session. */
type Other = { id: string; title: string; root: string; branch: string; updated: number; open: Record<string, number>; gh: GhSummary | null };
type Pick = { input: string; repo: string; title: string; updated: number };
type Picks = { requested: Pick[]; mine: Pick[]; branches: Pick[]; problem: string };
type Finding = {
  id: string;
  file: string;
  line: number;
  side?: string;
  severity: string;
  category?: string;
  verdict?: string;
  summary: string;
  short_summary?: string;
  failure_scenario?: string;
  status?: string;
  github?: { postedAt?: string; url?: string; reviewUrl?: string };
};
type PageThread = { id: string; file: string; line: number; side: string; summary: string; posted?: boolean; stale?: boolean };
/**
 * What the framed page's tools row shows, as the page posts it
 * (lookout/page/review.js postState): the header row draws it instead.
 */
type PageState = {
  gate: { cls: string; text: string; title: string; go: boolean };
  mode: { cls: string; text: string; title: string };
  layout: string;
  /** The page draws unified because its diff column is too narrow for split; `layout` is still the saved choice. */
  auto?: boolean;
  overview: boolean;
  map: boolean;
  hasMap: boolean;
  keys: boolean;
  /** Whether the page's file list shows its own Overview row. */
  ovRow?: boolean;
  /** Open findings by severity, the set the gate pill counts. */
  open?: Record<string, number>;
  /** Open human comment threads on the review page. */
  threads?: PageThread[];
  /** Stale reasons keyed by item id. */
  stale?: Record<string, string>;
  /** Ids of findings and threads already posted to GitHub. */
  postedIds?: string[];
};
/**
 * How the header row gives up width when it runs short, one step at a time:
 * the GitHub link folds into ⋯, the View ▾ menu's items (Overview, Map,
 * Split or Unified, keyboard shortcuts) move to the top of ⋯, and "N
 * findings · M picked ▾" shortens to an icon and "M/N ▾". The title keeps
 * TITLE_MIN until every step is taken, and never goes under 12ch before
 * that (review.css .r-name); only then may it shrink further. The gate pill
 * and the findings button never leave the row. Live is only its dot at
 * every width, so it takes no step. While the page draws unified because it
 * is too narrow for split, Split and Unified are not in the View menu at
 * all; a View menu left with one item is no menu: the item goes in ⋯.
 */
const FOLDS = ["github", "view", "findings"] as const;
type Fold = (typeof FOLDS)[number];
/** How long a banner's target waits for its review's page to be ready. */
const FOCUS_WAIT_MS = 90_000;
/** The title keeps this much width before anything folds. */
const TITLE_MIN = 160;

// Short names: the side is narrow. What each depth means is the select's title.
const DEPTHS: [string, string][] = [
  ["low", "Low depth"],
  ["medium", "Medium depth"],
  ["high", "High depth"],
  ["xhigh", "Extra high"],
  ["max", "Max depth"],
];
const DEPTH_MEANS: Record<string, string> = {
  low: "Low: blockers and majors only",
  medium: "Medium: everything but nits",
  high: "High: everything the diff supports",
  xhigh: "Extra high: reads whole files and their callers",
  max: "Max: exhaustive",
};
// One fresh reviewer, or lookout's review panel: a lead, three finders and a
// skeptic on each blocker or major, several times the tokens.
const REVIEWERS: [string, string][] = [
  ["agent", "One reviewer"],
  ["panel", "Panel"],
];
const MODELS: [string, string][] = [
  ["", "Default"],
  ["haiku", "Haiku"],
  ["sonnet", "Sonnet"],
  ["opus", "Opus"],
  ["fable", "Fable"],
];
/** How a review runs unless the form is changed; ⌘K starts one so too. */
export const RUN_DEFAULTS = { depth: "high", model: "", reviewer: "agent" };
const SEVERITIES = ["blocker", "major", "minor", "nit"];
const RUNNING = new Set(["resolving", "cloning", "fetching", "opening", "reviewing", "ingesting", "claims"]);
/** A running review's steps, each with the statuses that belong to it. */
const STEPS: [string[], string][] = [
  [["resolving"], "Find it on GitHub"],
  [["cloning", "fetching"], "Fetch the code"],
  [["opening"], "Open the diff"],
  [["reviewing"], "Review"],
  [["ingesting"], "Save the findings"],
  [["claims"], "Check the claims"],
];
const SEL_KEY = "seamux.lookout.selected";
const getLanding = (cwd: string, merge: string) => invoke<Landing | null>("landing_get", { cwd, merge });
/** "shown" when the reader opened the review list beside an open review; folded otherwise. */
const LIST_KEY = "seamux.lookout.list";
const SVG = "http://www.w3.org/2000/svg";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function btn(text: string, onClick: () => void, cls = "r-btn"): HTMLButtonElement {
  const b = el("button", cls, text);
  b.type = "button";
  b.addEventListener("click", onClick);
  return b;
}

function select(options: [string, string][], value: string): HTMLSelectElement {
  const s = el("select", "r-select");
  for (const [v, label] of options) s.append(new Option(label, v));
  s.value = value;
  return s;
}

/** A small check mark, for a finished step. */
function check(): SVGSVGElement {
  const s = document.createElementNS(SVG, "svg");
  s.setAttribute("viewBox", "0 0 12 12");
  s.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(SVG, "path");
  p.setAttribute("d", "M2.5 6.5 5 9l4.5-6");
  s.append(p);
  return s;
}

/** A small cross, for failed checks. */
function cross(): SVGSVGElement {
  const s = document.createElementNS(SVG, "svg");
  s.setAttribute("viewBox", "0 0 12 12");
  s.setAttribute("aria-hidden", "true");
  s.setAttribute("class", "r-cross");
  const p = document.createElementNS(SVG, "path");
  p.setAttribute("d", "M3 3l6 6M9 3l-6 6");
  s.append(p);
  return s;
}

/** Three dots, for the menu that holds what is used less. */
function dots(): SVGSVGElement {
  const s = document.createElementNS(SVG, "svg");
  s.setAttribute("viewBox", "0 0 16 16");
  s.setAttribute("aria-hidden", "true");
  for (const x of [3.5, 8, 12.5]) {
    const c = document.createElementNS(SVG, "circle");
    c.setAttribute("cx", String(x));
    c.setAttribute("cy", "8");
    c.setAttribute("r", "1.4");
    s.append(c);
  }
  return s;
}

/** GitHub's mark, drawn as SVG (no emoji, no font). */
function ghMark(): SVGSVGElement {
  const s = document.createElementNS(SVG, "svg");
  s.setAttribute("viewBox", "0 0 16 16");
  s.setAttribute("class", "r-ghmark");
  s.setAttribute("aria-hidden", "true");
  const p = document.createElementNS(SVG, "path");
  p.setAttribute("d", "M8 1a7 7 0 0 0-2.2 13.6c.4.1.5-.2.5-.4v-1.3c-2 .4-2.4-.9-2.4-.9-.3-.8-.8-1.1-.8-1.1-.7-.5 0-.5 0-.5.7.1 1.1.8 1.1.8.6 1.1 1.7.8 2.1.6.1-.5.3-.8.5-1-1.6-.2-3.2-.8-3.2-3.5 0-.8.3-1.4.7-1.9 0-.2-.3-.9.1-1.9 0 0 .6-.2 1.9.7a6.6 6.6 0 0 1 3.5 0c1.3-.9 1.9-.7 1.9-.7.4 1 .1 1.7.1 1.9.4.5.7 1.1.7 1.9 0 2.7-1.6 3.3-3.2 3.5.3.2.5.7.5 1.3v2c0 .2.1.5.5.4A7 7 0 0 0 8 1Z");
  s.append(p);
  return s;
}

/** Three short lines, for the Findings button when the row is short of width. */
function listIcon(): SVGSVGElement {
  const s = document.createElementNS(SVG, "svg");
  s.setAttribute("viewBox", "0 0 16 16");
  s.setAttribute("aria-hidden", "true");
  s.setAttribute("class", "r-icon");
  for (const y of [4, 8, 12]) {
    const l = document.createElementNS(SVG, "path");
    l.setAttribute("d", `M3 ${y}h10`);
    s.append(l);
  }
  return s;
}

/** The gate as `lookout gate` reads it: an open blocker or major blocks. */
function verdict(open: Record<string, number>): "blocked" | "pass" {
  return (open.blocker ?? 0) + (open.major ?? 0) > 0 ? "blocked" : "pass";
}

/** 0:42, 3:07, 1:02:09. */
function clock(secs: number): string {
  const s = Math.max(0, Math.floor(secs));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n: number) => String(n).padStart(2, "0");
  return h ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

/** "just now", "5m ago", "3h ago", "2d ago". */
function ago(secs: number): string {
  if (!secs) return "";
  const d = Date.now() / 1000 - secs;
  if (d < 60) return "just now";
  if (d < 3600) return `${Math.floor(d / 60)}m ago`;
  if (d < 86400) return `${Math.floor(d / 3600)}h ago`;
  if (d < 60 * 86400) return `${Math.floor(d / 86400)}d ago`;
  if (d < 365 * 86400) return `${Math.floor(d / (30 * 86400))}mo ago`;
  return `${Math.floor(d / (365 * 86400))}y ago`;
}

/** A live elapsed-time span; the tab's ticker keeps it current. */
function since(t: number, cls = "r-clock"): HTMLElement {
  const s = el("span", cls, clock(Date.now() / 1000 - t));
  s.dataset.since = String(t);
  return s;
}

/**
 * Open findings by severity, worded as the page's gate pill words them
 * (lookout/page/review.js gateText): "1 blocker, 1 major open".
 */
/** "3 open", as the gate pill says it; openSummary is the breakdown for its tooltip. */
function openCount(open: Record<string, number>): string {
  const n = SEVERITIES.reduce((t, s) => t + (open[s] ?? 0), 0);
  return n ? `${n} open` : "no open findings";
}

function openSummary(open: Record<string, number>): string {
  const parts = SEVERITIES.filter((s) => open[s]).map((s) => `${open[s]} ${s}`);
  return parts.length ? `${parts.join(", ")} open` : "no open findings";
}

/** Which run of a job this is: Re-review keeps the id and restarts the clock. */
function runOf(j: Job): string {
  return `${j.started}|${j.review_id}`;
}

function stepOf(status: string): number {
  return STEPS.findIndex(([ss]) => ss.includes(status));
}

/** The Lookout tab: reviews on the left, the one picked filling the right. */
export class ReviewView {
  private clockTimer = 0;
  private jobs: Job[] = [];
  private others: Other[] = [];
  private picks: Picks | null = null;
  private picksAt = 0;
  private selected: string | null = null;
  /** A review asked for that the list's newest may not hold. */
  private also: string | null = null;
  /** Whether the review list shows beside an open review. With none open it always shows. */
  private listShown = false;
  /** The review whose frame couldn't load: its header keeps the verdict chip. */
  private frameDown = "";
  /** The framed page's tools, once it posts them; its origin, to talk back. */
  private pageState: PageState | null = null;
  private pageOrigin = "";
  /** The picked ids last posted to the framed page, so it is told only of a change. */
  private sentPicks = "";
  /** How many of FOLDS the header row has folded into its ⋯ menu, and the width it fitted. */
  private fold = 0;
  private fitWidth = 0;

  /** Every workspace's PRs (landing_prs), and each merged one's landing
   *  by its merge commit (landing_get), for the rail (release.ts). */
  private prs: PrRow[] = [];
  private lands = new Map<string, Landing | null>();
  /** deep-plan ship's dry-run verdict per worktree, for the Merge stage:
   *  asked when the stage is drawn, again after five minutes (each ask is a
   *  fetch and a few gh calls); a failed ask keeps the last good one. */
  private ships = new Map<string, { at: number; v: ShipView | null; asking: boolean }>();
  /** The stage each change was last shown at, by its list key. */
  private stageSel = new Map<string, Stage>();
  private stageBox = el("div", "r-stage");
  private side = el("aside", "r-side");
  private main = el("section", "r-main");
  private input = el("input", "r-input");
  private pickBox = el("div", "r-picks");
  private depth = select(DEPTHS, RUN_DEFAULTS.depth);
  private model = select(MODELS, RUN_DEFAULTS.model);
  private reviewer = select(REVIEWERS, RUN_DEFAULTS.reviewer);
  private go = el("button", "r-btn primary", "Review");
  private err = el("p", "r-err");
  private list = el("div", "r-list");
  /** The page's header row: it lives in the window's top bar (main.ts puts
   *  it in #deck), not in this panel. */
  readonly head = el("header", "r-mhead");
  /** The PR rail (Review, PR, Merge, Land), under the header in the panel. */
  private railBox = el("div", "r-railbox");
  private ctl = el("div", "r-ctl");
  private frameBox = el("div", "r-frame");
  /** What the head and controls, and the frame, last drew. */
  private drawn = "";
  private framed = "";

  private findings = new Map<string, { key: string; rows: Finding[]; loaded?: boolean }>();
  /**
   * What a done post or a Re-review asks of the reader, for the review it
   * was done on (`sel`): shown in that review's detail line, not as an
   * error, and dropped when another review is picked.
   */
  private note: { sel: string; text: string; link?: string; code?: string } | null = null;
  /** Per review: the ticked findings/comments (the picks) and a pending confirm. */
  private ticked = new Map<string, Set<string>>();
  /** Jobs whose default blocker/major picks have been applied once findings loaded. */
  private defaultedTicks = new Set<string>();
  /** Per review: top-level review commentary and per-item GitHub notes. */
  private postIntro = new Map<string, string>();
  private itemNotes = new Map<string, Map<string, string>>();
  /** Pending job posts whose commentary/notes should clear only once j.posted updates. */
  private pendingPostClear = new Map<string, { prevPosted: string; ids: string[]; seenBusy: boolean }>();
  /** Open Post to GitHub modal dialog, if any. */
  private postDialog: HTMLDialogElement | null = null;
  /** The job whose ⋯ menu is open, if any. */
  private moreOpen: string | null = null;
  /** Logs the reader opened or closed, so a redraw keeps them that way. */
  private logOpen = new Map<string, boolean>();
  private confirm = new Map<string, "post" | "push" | "remove" | "remove-unreadable" | "orphan" | "stop-orphan">();
  /** Whether the Lookout tab is the one in view (main.ts says). */
  private shown = false;
  /** The reviews and places in them shown, for Back and Forward. */
  private nav = new NavStack<Stop>();
  private navbar = new NavBar((by) => this.travel(by));
  private moving = false;
  /** Where the framed page is (inject/nav.js), and where it is to go once it loads. */
  private frameAt: string | undefined;
  private frameWant: { path: string; y?: number } | null = null;
  /** A banner's target, waiting for its review's page to say it is ready. */
  private pendingFocus: { review: string; item: string; at: number } | null = null;
  /** The review last told to the notifier as on screen. */
  private told: string | null | undefined = undefined;
  /** The terminal review whose findings are being posted, or "". */
  private posting = "";
  /** Per job: the run its ticks, findings and confirm belong to. */
  private runs = new Map<string, string>();

  /** The form's Review is filled only with something to review: an empty
   *  form's Review was the loudest control beside a change waiting on you.
   *  Called on every input and wherever code sets the input's value. */
  private fillGo(): void {
    this.go.classList.toggle("primary", !!this.input.value.trim());
  }

  constructor(private root: HTMLElement) {
    this.root.className = "review";
    try {
      this.selected = localStorage.getItem(SEL_KEY);
      this.listShown = localStorage.getItem(LIST_KEY) === "shown";
    } catch {
      /* no storage: start with nothing picked */
    }

    this.input.type = "text";
    this.input.placeholder = "owner/repo#123 · owner/repo@branch · a GitHub URL";
    this.input.setAttribute("aria-label", "GitHub repo, branch or pull request");
    this.input.spellcheck = false;
    this.input.autocomplete = "off";
    this.input.addEventListener("focus", () => void this.showPicks());
    this.input.addEventListener("input", () => this.drawPicks());
    this.input.addEventListener("blur", () => (this.pickBox.hidden = true));
    this.input.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      // Not the document's Escape, which hides the whole window: the first
      // closes the suggestions, the next leaves the input.
      e.stopPropagation();
      if (this.pickBox.hidden) this.input.blur();
      else this.pickBox.hidden = true;
    });
    this.pickBox.hidden = true;
    // Keep focus in the input while a pick is clicked.
    this.pickBox.addEventListener("mousedown", (e) => e.preventDefault());
    this.go.type = "submit";
    this.input.addEventListener("input", () => this.fillGo());
    this.input.addEventListener("change", () => this.fillGo());
    this.fillGo();
    this.depth.setAttribute("aria-label", "Depth");
    this.model.setAttribute("aria-label", "Model");
    this.model.title = "Model (Default is Claude Code's own; a profile is another vendor's model through a router)";
    // The person's models profiles, after Claude's aliases.
    void invoke<string[]>("review_profiles").then((names) => {
      for (const n of names) this.model.append(new Option(`${n} (profile)`, `profile:${n}`));
    }).catch((e) => (this.err.textContent = `No profiles offered: could not read your models file: ${String(e)}`));
    this.reviewer.setAttribute("aria-label", "Reviewer");
    this.reviewer.title = "One fresh reviewer, or a panel: a lead and three finders, then a skeptic on each blocker or major (several times the tokens)";
    const means = () => (this.depth.title = DEPTH_MEANS[this.depth.value] ?? "");
    means();
    this.depth.addEventListener("change", means);

    const form = el("form", "r-form");
    const field = el("div", "r-field");
    field.append(this.input, this.pickBox);
    const opts = el("div", "r-opts");
    opts.append(this.depth, this.model, this.reviewer, this.go);
    form.append(el("span", "r-title", "New review"), field, opts, this.err);
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.start(this.input.value.trim(), this.depth.value, this.model.value, this.reviewer.value);
    });
    this.side.append(form, this.list);
    this.stageBox.hidden = true;
    this.head.dataset.deck = "review";
    this.main.append(this.railBox, this.ctl, this.stageBox, this.frameBox);
    this.root.append(this.side, this.main);

    // A click anywhere but the ⋯ menu closes it. A click in the framed page
    // never reaches this document, but it takes focus: the window blurs.
    // Closed in place, not by redrawing the header: a redraw on mousedown
    // replaced the button under the pointer, so that press never clicked.
    const closeMore = () => {
      if (!this.moreOpen) return;
      this.moreOpen = null;
      this.head.querySelector(".r-menu")?.remove();
      this.head.querySelector(".r-more-btn")?.setAttribute("aria-expanded", "false");
    };
    document.addEventListener("mousedown", (e) => {
      if (!(e.target instanceof Element && e.target.closest(".r-more"))) closeMore();
    });
    window.addEventListener("blur", closeMore);

    // A narrower window folds the header's lesser tools into ⋯; a wider one
    // brings them back. Only a change of width refits.
    // One refit a frame while the window is dragged, not one per resize event.
    let fitFrame = 0;
    new ResizeObserver(() => {
      if (fitFrame) return;
      fitFrame = requestAnimationFrame(() => {
        fitFrame = 0;
        const w = this.head.clientWidth;
        if (w && w !== this.fitWidth) this.render(true);
      });
    }).observe(this.head);
    // The page's keys work from the header too, for a tool folded into ⋯
    // after the reader clicked a header button (the page has the keys otherwise).
    this.head.addEventListener("keydown", (e) => {
      const p = this.pageState;
      if (!p || e.metaKey || e.ctrlKey || e.altKey || /^(INPUT|TEXTAREA|SELECT)$/.test((e.target as Element).tagName)) return;
      const op = ({ o: "overview", m: "map", v: "layout", "?": "keys" } as Record<string, string>)[e.key];
      if (!op || (op === "map" && !p.hasMap)) return;
      e.preventDefault();
      this.tell(op, op === "layout" ? { layout: p.layout === "split" ? "unified" : "split" } : {});
    });

    // The framed page's tools come up onto the header row: the page says
    // hello, this answers "host", and the page then hides its own row and
    // posts what it would show. Only from the frame shown, at its origin.
    window.addEventListener("message", (e) => {
      const f = this.frameBox.querySelector("iframe");
      if (!f || e.source !== f.contentWindow || e.origin !== this.pageOrigin) return;
      const d = e.data as { lookout?: string; seamux?: string; gate?: unknown; mode?: unknown } | null;
      if (!d || typeof d !== "object") return;
      // Its other links, as any seamux page hands them over (panelinks.ts).
      if (d.seamux === "open") return void openers().openFramed(d, e.origin);
      if (d.seamux === "at") return this.at(f, d as object);
      if (d.lookout === "hello") {
        // A page that says hello is new (or reloaded itself): it holds no
        // picks, so the next render sends them again.
        this.sentPicks = "";
        f.contentWindow?.postMessage({ lookout: "host" }, this.pageOrigin);
      }
      else if (d.lookout === "rereview") this.rereview();
      else if (d.lookout === "togglePick") {
        const id = (d as { id?: unknown }).id;
        if (typeof id === "string" && /^[ft]\d+$/.test(id)) this.togglePickFromPage(id);
      }
      else if (d.lookout === "itemNote") {
        const id = (d as { id?: unknown }).id;
        const text = (d as { text?: unknown }).text;
        if (typeof id === "string" && /^[ft]\d+$/.test(id) && typeof text === "string") this.setItemNoteFromPage(id, text);
      }
      else if (d.lookout === "openPost") this.openPostForActive();
      // The page's GitHub links: the webview opens no windows, so the app's
      // open_url hands them to the browser. Only github.com, as the page sends.
      else if (d.lookout === "open") {
        const url = (d as { url?: unknown }).url;
        if (typeof url === "string" && /^https:\/\/github\.com\//.test(url)) void invoke("open_url", { url }).catch((err) => (this.err.textContent = String(err)));
      }
      else if (d.lookout === "state" && d.gate && typeof d.gate === "object" && d.mode && typeof d.mode === "object") {
        this.pageState = d as unknown as PageState;
        this.flushFocus();
        this.render();
      }
    });

    // The tab's own new-tab links (GitHub, a posted review) open in the
    // browser through open_url, which takes web links only.
    const webLinks = (e: MouseEvent) => {
      const a = (e.target as HTMLElement | null)?.closest?.('a[target="_blank"]') as HTMLAnchorElement | null;
      if (!a || !/^https?:\/\//.test(a.href)) return;
      e.preventDefault();
      void invoke("open_url", { url: a.href }).catch((err) => (this.err.textContent = String(err)));
    };
    // The header sits in the top bar, outside the panel: its GitHub link too.
    this.root.addEventListener("click", webLinks);
    this.head.addEventListener("click", webLinks);

    // The ages tick only while someone can read them (clockRuns).
    onActivity(() => this.clockRuns());
  }

  /** The "since" ages count up each second while the tab and the window
   *  show; hidden, nothing ticks, and showing again puts them right at once. */
  private clockRuns(): void {
    const on = this.shown && !isWindowHidden();
    if (on === !!this.clockTimer) return;
    if (!on) {
      clearInterval(this.clockTimer);
      this.clockTimer = 0;
      return;
    }
    const tick = () => {
      const now = Date.now() / 1000;
      for (const box of [this.root, this.head]) for (const s of box.querySelectorAll<HTMLElement>("[data-since]")) s.textContent = clock(now - Number(s.dataset.since));
    };
    tick();
    this.clockTimer = window.setInterval(tick, 1000);
  }

  async begin(): Promise<void> {
    await listen<Job[]>("review:frame", (e) => this.take(e.payload));
    this.take(await invoke<Job[]>("review_jobs"));
    void this.loadOthers();
    void this.loadPrs();
    // Told, not polled: the hub says when a review or a landing changes, and
    // the window coming back reads both again.
    const lists = () => {
      void this.loadOthers();
      void this.loadPrs();
    };
    // A landing moves on its own: the one on show is read again as it does.
    const landing = () => {
      const pr = this.prFor(this.selected);
      if (this.root.isConnected && pr?.merge) void this.loadLanding(pr, true);
    };
    void listen("hub:reviews", lists);
    void listen("hub:landings", landing);
    onShown(() => {
      lists();
      landing();
    });
  }

  private async loadPrs(): Promise<void> {
    try {
      this.prs = await invoke<PrRow[]>("landing_prs");
    } catch (e) {
      console.error("landing_prs", e);
      return;
    }
    await readLandings(this.prs, this.lands, getLanding);
    this.render();
  }

  /** Ship's verdict for an open PR's worktree, from the cache; asks for a
   *  fresh one when there is none or it is a minute old, and redraws then. */
  private shipFor(pr: PrRow): ShipView | null {
    if (!asksShip(pr)) return null;
    const c = this.ships.get(pr.cwd);
    if (!c || (!c.asking && Date.now() - c.at > 300_000)) {
      this.ships.set(pr.cwd, { at: c?.at ?? 0, v: c?.v ?? null, asking: true });
      void invoke<ShipView>("ship_view", { cwd: pr.cwd }).then(
        (v) => { this.ships.set(pr.cwd, { at: Date.now(), v, asking: false }); this.render(true); },
        () => { this.ships.set(pr.cwd, { at: Date.now(), v: this.ships.get(pr.cwd)?.v ?? null, asking: false }); });
    }
    return c?.v ?? null;
  }

  /** The person's Ship it: deep-plan ship --merge for the PR's worktree. Ship's
   *  verdict and the PR list are read again after it, so the stage shows what
   *  happened. */
  private async shipIt(pr: PrRow): Promise<ShipMerged> {
    const r = await invoke<ShipMerged>("ship_merge", { cwd: pr.cwd });
    this.ships.delete(pr.cwd);
    void this.loadPrs();
    return r;
  }

  /** The person's Stop watch: deep-plan watch stop --from person for the
   *  PR's worktree. Ship's verdict is read again after it, so the stage
   *  shows the watch ended. */
  private async stopWatch(pr: PrRow): Promise<WatchStopped> {
    const r = await invoke<WatchStopped>("ship_watch_stop", { cwd: pr.cwd });
    // Ask ship again now, keeping the old verdict until the new one comes, so
    // the watch line says stopped and Stop goes; shipFor redraws on its answer.
    const c = this.ships.get(pr.cwd);
    if (c) this.ships.set(pr.cwd, { ...c, at: 0, asking: false });
    this.shipFor(pr);
    void this.loadPrs();
    return r;
  }

  private async loadLanding(pr: PrRow, draw: boolean): Promise<void> {
    if (await readLandings([pr], this.lands, getLanding) && draw) this.render();
  }

  /** The workspace PR a list entry is about: a pasted review's PR, a
   *  session review's linked PR, or a PR row itself. */
  private prFor(sel: string | null): PrRow | null {
    if (!sel) return null;
    const same = (u: string) => (p: PrRow) => p.url.toLowerCase() === u.toLowerCase();
    if (sel.startsWith("pr:")) return this.prs.find(same(sel.slice(3))) ?? null;
    const j = sel.startsWith("job:") ? this.jobs.find((x) => `job:${x.id}` === sel) : undefined;
    if (j?.repo && j.pr) return this.prs.find(same(`https://github.com/${j.repo}/pull/${j.pr}`)) ?? null;
    const o = sel.startsWith("other:") ? this.others.find((x) => `other:${x.id}` === sel) : undefined;
    if (o?.gh?.url) return this.prs.find(same(o.gh.url)) ?? null;
    return null;
  }

  private landOf(pr: PrRow | null): Landing | null {
    return pr?.merge ? (this.lands.get(pr.merge.sha) ?? null) : null;
  }

  /** A change's landing, from a Dock card's land log or the Wake's chip:
   *  its review (or its PR row) picked, at the Land stage. */
  async focusLanding(cwd: string, merge: string): Promise<void> {
    await this.focusPrBy((p) => p.merge?.sha === merge, cwd, "land");
  }

  /** A pull request, from the Wake's Lookout button on its card: its review
   *  (or its PR row) picked, at the stage it has reached, or at `stage`
   *  (a chat's Ship surface opens Merge, where Ship it lives). */
  async focusPr(cwd: string, url: string, stage?: Stage): Promise<void> {
    const u = url.toLowerCase();
    await this.focusPrBy((p) => p.url.toLowerCase() === u, cwd, stage);
  }

  /** The PR row that matches, in cwd's workspace when there are two. A stage
   *  picked by hand earlier gives way to the one asked for, or to the one
   *  the PR has reached. */
  private async focusPrBy(match: (p: PrRow) => boolean, cwd: string, stage?: Stage): Promise<void> {
    if (!this.prs.some(match)) await this.loadPrs();
    const pr = this.prs.find((p) => match(p) && (!cwd || p.cwd === cwd)) ?? this.prs.find(match);
    if (!pr) return;
    const same = (u: string) => u.toLowerCase() === pr.url.toLowerCase();
    const job = this.jobs.find((j) => j.repo && j.pr && same(`https://github.com/${j.repo}/pull/${j.pr}`));
    const other = this.others.find((o) => o.gh?.url && same(o.gh.url));
    const sel = job ? `job:${job.id}` : other ? `other:${other.id}` : `pr:${pr.url}`;
    if (stage) this.stageSel.set(sel, stage);
    else this.stageSel.delete(sel);
    await this.loadLanding(pr, false);
    this.pick(sel);
  }

  /**
   * The framed page's Re-review (its PR strip offers it when the PR's head
   * has moved past the review). A pasted review runs again from the new
   * head; a terminal review's reviewer belongs to its session.
   */
  private rereview(): void {
    const sel = this.selected ?? "";
    const job = this.jobs.find((j) => `job:${j.id}` === sel);
    if (job) {
      if (!RUNNING.has(job.status) && !job.busy) void this.start(job.input, job.depth, job.model, job.reviewer || "agent", job);
      return;
    }
    const o = this.others.find((x) => `other:${x.id}` === sel);
    if (!o) return;
    this.note = { sel, text: "Re-review from its session:", code: `lookout prompt ${o.id}` };
    this.render(true);
  }

  /** main.ts: the tab was selected. Keys go to the review list (the one
   *  selected, else the first), or to its button while the list is folded. */
  focusMain(): boolean {
    const b = this.root.classList.contains("folded")
      ? this.head.querySelector<HTMLElement>(".r-list-btn")
      : (this.list.querySelector<HTMLElement>(".r-item.on") ?? this.list.querySelector<HTMLElement>(".r-item"));
    b?.focus();
    return !!b && document.activeElement === b;
  }

  /** The ⋯ menu's "Show beside the work": the review in the Dock's side
   *  column, in its workspace, its other home. */
  private besideItem(id: string, title: string): HTMLButtonElement {
    const b = btn("Show beside the work", () => void openers().openPage(`/review/${id}`, title), "r-btn quiet");
    b.title = "Open this review in the Dock, beside its workspace's terminal";
    return b;
  }

  /** main.ts: the Lookout tab came into view, or left it. */
  setShown(on: boolean): void {
    this.shown = on;
    this.tellLooking();
    this.clockRuns();
  }

  /**
   * The notifier skips a PR banner for the review on screen
   * (notify_app.rs notify_review_looking): say which that is, on a change.
   */
  private tellLooking(): void {
    const now = this.shown && this.framed ? this.framed : null;
    if (now === this.told) return;
    this.told = now;
    void invoke("notify_review_looking", { review: now }).catch(() => {});
  }

  /**
   * A PR banner's click: show review `review` (a pasted one's review id, or
   * a terminal review's) and have its page go to `item`, once the page has
   * said it is ready. A terminal review past the list's newest twelve is
   * asked for by its id.
   */
  async focus(review: string, item: string): Promise<void> {
    const find = () => {
      const j = this.jobs.find((x) => x.review_id === review);
      if (j) return `job:${j.id}`;
      const o = this.others.find((x) => x.id === review);
      return o ? `other:${o.id}` : null;
    };
    let sel = find();
    if (!sel) {
      this.also = review;
      await this.loadOthers();
      this.also = null;
      sel = find();
    }
    if (!sel) {
      this.err.textContent = `That review (${review}) is no longer listed.`;
      return;
    }
    this.pendingFocus = { review, item, at: Date.now() };
    if (this.selected !== sel) this.pick(sel);
    this.flushFocus();
  }

  /** ⌘K: the run `id`, just started or from before, as it goes. */
  async focusJob(id: string): Promise<void> {
    this.err.textContent = "";
    if (!this.jobs.some((j) => j.id === id)) this.take(await invoke<Job[]>("review_jobs"));
    this.pick(`job:${id}`);
  }

  /** Hands a waiting banner target to the framed page, once it is that review's and ready. */
  private flushFocus(): void {
    const p = this.pendingFocus;
    // A target waits only for its own review's page, and not for long: the
    // reader may have moved on, and a page should not jump unasked later.
    if (p && (Date.now() - p.at > FOCUS_WAIT_MS || (this.framed && this.framed !== p.review && this.pageState))) this.pendingFocus = null;
    if (!p || this.pendingFocus !== p || this.framed !== p.review || !this.pageState) return;
    this.pendingFocus = null;
    this.tell("focus", { item: p.item });
  }

  // ---- data ----

  private take(jobs: Job[]): void {
    this.jobs = jobs;
    // Re-review keeps the job's id but starts a new run, and lookout numbers
    // findings per review (f1, f2…): ticks kept from the last run would name
    // other findings in this one.
    for (const j of jobs) {
      const run = runOf(j);
      const was = this.runs.get(j.id);
      if (was !== undefined && was !== run) this.forget(j.id);
      this.runs.set(j.id, run);
      const pending = this.pendingPostClear.get(j.id);
      if (pending) {
        if (j.posted && j.posted !== pending.prevPosted) {
          this.postIntro.delete(j.id);
          const m = this.itemNotes.get(j.id);
          if (m) for (const id of pending.ids) m.delete(id);
          this.pendingPostClear.delete(j.id);
        } else if (j.busy) {
          pending.seenBusy = true;
        } else if (pending.seenBusy) {
          // Post finished without updating j.posted (failed): keep commentary drafts.
          this.pendingPostClear.delete(j.id);
        }
      }
    }
    this.render();
  }

  /** Drops what the picker, notes and confirms held for a job's last run. */
  private forget(id: string): void {
    this.ticked.delete(id);
    this.defaultedTicks.delete(id);
    this.postIntro.delete(id);
    this.itemNotes.delete(id);
    this.pendingPostClear.delete(id);
    this.findings.delete(id);
    this.confirm.delete(id);
    if (this.moreOpen === id || this.moreOpen === `find:${id}`) this.moreOpen = null;
  }

  /** Key in `ticked` / `itemNotes` / `postIntro` for the currently selected review. */
  private activeKey(): string | null {
    const sel = this.selected ?? "";
    if (sel.startsWith("job:")) return sel.slice(4);
    if (sel.startsWith("other:")) return sel;
    return null;
  }

  /** Toggles one item's picked state when clicked directly on its card in the diff. */
  private togglePickFromPage(id: string): void {
    const key = this.activeKey();
    if (!key) return;
    const t = this.ticked.get(key) ?? new Set<string>();
    if (t.has(id)) t.delete(id);
    else t.add(id);
    this.ticked.set(key, t);
    this.render(true);
  }

  /** Saves or clears per-item GitHub commentary edited right on a card in the diff. */
  private setItemNoteFromPage(id: string, text: string): void {
    const key = this.activeKey();
    if (!key) return;
    const clean = text.trim();
    const map = this.itemNotes.get(key) ?? new Map<string, string>();
    if (clean) {
      map.set(id, clean);
      const t = this.ticked.get(key) ?? new Set<string>();
      t.add(id);
      this.ticked.set(key, t);
    } else map.delete(id);
    this.itemNotes.set(key, map);
    this.render(true);
  }

  /** Opens the Post to GitHub modal for an app-run review job. */
  private openPostForJob(job: Job, rows: Finding[]): void {
    if (!job.pr) return;
    this.openPostDialog({
      key: job.id,
      repo: job.repo,
      pr: job.pr,
      rows,
      busy: !!job.busy,
      onPost: (ids, intro, notes) => {
        this.pendingPostClear.set(job.id, { prevPosted: job.posted, ids, seenBusy: false });
        void this.run(job, "review_post", { ids, intro, notes }).then((ok) => {
          if (!ok) this.pendingPostClear.delete(job.id);
        });
      },
    });
  }

  /** Opens the Post to GitHub modal for the active review (from the PR strip or top bar). */
  private openPostForActive(): void {
    const sel = this.selected ?? "";
    const job = sel.startsWith("job:") ? this.jobs.find((j) => `job:${j.id}` === sel) : undefined;
    if (job && job.pr && job.status === "ready") {
      this.openPostForJob(job, this.findings.get(job.id)?.rows ?? []);
      return;
    }
    const other = sel.startsWith("other:") ? this.others.find((o) => `other:${o.id}` === sel) : undefined;
    if (other?.gh && !["merged", "closed"].includes(other.gh.state.toLowerCase())) {
      const key = `other:${other.id}`;
      const rows = this.findings.get(key)?.rows ?? [];
      this.openPostDialog({
        key,
        repo: other.gh.repo,
        pr: other.gh.pr,
        rows,
        busy: this.posting === other.id,
        onPost: (ids, intro, notes) => void this.postOther(other, ids, intro, notes),
      });
    }
  }

  private async loadOthers(): Promise<void> {
    try {
      const also = this.also ?? (this.selected?.startsWith("other:") ? this.selected.slice(6) : null);
      this.others = await invoke<Other[]>("review_others", { also });
      this.render();
    } catch (e) {
      console.error("review_others", e);
    }
  }

  private async loadPicks(): Promise<void> {
    if (this.picks && Date.now() - this.picksAt < 5 * 60_000) return;
    this.picksAt = Date.now();
    try {
      this.picks = await invoke<Picks>("review_suggest");
    } catch (e) {
      this.picks = { requested: [], mine: [], branches: [], problem: String(e) };
    }
    this.drawPicks();
  }

  private async loadFindings(j: Job): Promise<void> {
    // The framed page's counts move first when the reader resolves one there:
    // the list reloads then, so the button and the gate pill say the same number.
    // Only the framed job's page posts counts; another job's key leaves them out.
    const pageOpen = j.review_id && j.review_id === this.framed ? this.pageState?.open ?? null : null;
    const pagePosted = j.review_id && j.review_id === this.framed ? (this.pageState?.postedIds ?? []).join(",") : "";
    const key = `${runOf(j)}|${JSON.stringify(j.open)}|${JSON.stringify(pageOpen)}|${pagePosted}|${j.busy}|${j.ahead}`;
    if (this.findings.get(j.id)?.key === key) return;
    this.findings.set(j.id, { key, rows: this.findings.get(j.id)?.rows ?? [] });
    try {
      const all = await invoke<Finding[]>("review_findings", { id: j.id });
      const rows = all.filter((f) => f.status !== "resolved" && f.status !== "dismissed");
      // A newer run, or a newer state of this one, asked since: its answer stands.
      if (this.findings.get(j.id)?.key !== key) return;
      this.findings.set(j.id, { key, rows });
      // Blockers and majors start picked once findings load, even if the user
      // toggled a thread or opened the Post dialog before review_findings answered.
      if (!this.defaultedTicks.has(j.id)) {
        this.defaultedTicks.add(j.id);
        const t = this.ticked.get(j.id) ?? new Set<string>();
        for (const f of rows) if (f.severity === "blocker" || f.severity === "major") t.add(f.id);
        this.ticked.set(j.id, t);
      }
      this.render();
    } catch (e) {
      this.err.textContent = String(e);
    }
  }

  // ---- actions ----

  /** `again`: the card being reviewed again, when it is a Re-review. */
  private async start(input: string, depth: string, model: string, reviewer: string, again?: Job): Promise<void> {
    this.err.textContent = "";
    if (!input) return;
    this.go.disabled = true;
    try {
      const id = await invoke<string>("review_start", { input, depth, model, reviewer });
      this.forget(id);
      if (input === this.input.value.trim()) this.input.value = "";
      this.fillGo();
      this.pickBox.hidden = true;
      this.pick(`job:${id}`);
    } catch (e) {
      this.err.textContent = String(e);
      if (again) this.offerStop(again, e);
    } finally {
      this.go.disabled = false;
    }
  }

  private async run(j: Job, cmd: string, args: Record<string, unknown>): Promise<boolean> {
    this.err.textContent = "";
    let ok = true;
    try {
      await invoke(cmd, { id: j.id, ...args });
    } catch (e) {
      ok = false;
      this.err.textContent = String(e);
      this.offerStop(j, e);
    }
    this.render(true);
    return ok;
  }

  /** A refusal over an agent left running from the last session: offer to stop it. */
  private offerStop(j: Job, e: unknown): void {
    if (!String(e).includes(ORPHAN)) return;
    this.confirm.set(j.id, "orphan");
    this.render(true);
  }

  private async stopOrphan(j: Job): Promise<void> {
    this.err.textContent = "";
    try {
      await invoke("review_stop_orphan", { id: j.id });
    } catch (e) {
      this.err.textContent = String(e);
    }
    this.render(true);
  }

  /**
   * `files` and `commits`: the uncommitted files and unpushed commits the
   * confirm named. `unreadable`: it said git couldn't read the worktree.
   */
  private async remove(j: Job, files: number, commits: number, unreadable: boolean): Promise<void> {
    this.err.textContent = "";
    try {
      await invoke("review_remove", { id: j.id, files, commits, unreadable });
      if (this.selected === `job:${j.id}`) this.pick(null);
    } catch (e) {
      // Git found more than the confirm named (the card now has it), or
      // couldn't read the worktree: ask again, saying so.
      const why = String(e);
      this.err.textContent = why;
      if (why.includes(ORPHAN)) this.confirm.set(j.id, "orphan");
      else if (why.includes("nothing was removed")) this.confirm.set(j.id, "remove");
      else if (why.includes("couldn't read its worktree")) this.confirm.set(j.id, "remove-unreadable");
      this.render(true);
    }
  }

  private pick(sel: string | null): void {
    // Picking another review drops a banner target still waiting for its own.
    const p = this.pendingFocus;
    if (p && sel !== `job:${this.jobs.find((j) => j.review_id === p.review)?.id}` && sel !== `other:${p.review}`) this.pendingFocus = null;
    if (sel !== this.selected) {
      this.note = null;
      if (!this.moving) {
        // The one it began on was never picked: it is where Back starts.
        if (!this.nav.current() && this.selected) this.nav.visit({ key: this.selected, path: this.frameAt });
        if (sel) this.nav.visit({ key: sel });
      }
    }
    this.selected = sel;
    try {
      if (sel) localStorage.setItem(SEL_KEY, sel);
      else localStorage.removeItem(SEL_KEY);
    } catch {
      /* a convenience only */
    }
    this.render(true);
  }

  /** The stop is still listed, so Back can show it. */
  private stands = (s: Stop): boolean =>
    this.jobs.some((j) => `job:${j.id}` === s.key) || this.others.some((o) => `other:${o.id}` === s.key) || !!this.prFor(s.key);

  /** ⌘[ and ⌘]: back and forward, through reviews and places in one. */
  travel(by: 1 | -1): void {
    const s = this.nav.go(by, this.stands);
    if (!s) return;
    this.moving = true;
    // An earlier stop whose page never came (not ready yet) must not aim this one.
    this.frameWant = null;
    const f = this.frameBox.querySelector("iframe");
    if (s.path && this.selected === s.key && f) {
      if (this.frameAt !== s.path && moveFrame(f, this.frameAt, s.path, s.y) === "loads") this.frameWant = { path: s.path, y: s.y };
      this.frameAt = s.path;
    } else if (s.path) this.frameWant = { path: s.path, y: s.y };
    if (this.selected !== s.key) this.pick(s.key);
    this.moving = false;
    this.drawNav();
  }

  private drawNav(): void {
    this.navbar.show(!!this.nav.peek(-1, this.stands), !!this.nav.peek(1, this.stands));
  }

  /** The framed page says where it is. */
  private at(f: HTMLIFrameElement, d: { path?: unknown; load?: unknown; y?: unknown }): void {
    const path = pagePath(d.path);
    const key = this.selected;
    if (!path || !key) return;
    const was = this.frameAt;
    this.frameAt = path;
    if (d.load === true && this.frameWant) {
      const w = this.frameWant;
      this.frameWant = null;
      this.frameAt = w.path;
      sendTo(f, w.path, w.y);
    } else {
      if (!this.nav.current()) this.nav.visit({ key });
      if (d.load === true && (was === undefined || samePage(was, path))) this.nav.amend(key, path);
      else {
        if (typeof d.y === "number" && d.load !== true) this.nav.leave(key, d.y);
        this.nav.visit({ key, path });
      }
    }
    this.drawNav();
  }

  // ---- drawing ----

  private render(force = false): void {
    this.drawList();
    this.drawMain(force);
  }

  /** A review is open: one picked that is still there. */
  private hasOpen(): boolean {
    const sel = this.selected;
    return !!sel && (this.jobs.some((j) => `job:${j.id}` === sel) || this.others.some((o) => `other:${o.id}` === sel));
  }

  private toggleList(): void {
    this.listShown = !this.listShown;
    try {
      localStorage.setItem(LIST_KEY, this.listShown ? "shown" : "folded");
    } catch {
      /* a convenience only */
    }
    this.render(true);
  }

  private title(j: Job): string {
    const name = j.repo.split("/").pop() || j.repo || j.input;
    return `${name} · ${j.pr ? `PR #${j.pr}` : j.branch || (j.commit ? `commit ${j.commit.slice(0, 9)}` : j.input)}`;
  }

  private drawList(): void {
    const items: HTMLElement[] = [];
    const row = (sel: string, name: string, line: HTMLElement, dot: string) => {
      const b = el("button", `r-item${this.selected === sel ? " on" : ""}`);
      b.type = "button";
      b.setAttribute("aria-current", this.selected === sel ? "true" : "false");
      const top = el("span", "r-item-top");
      top.append(el("span", `r-dot ${dot}`), el("span", "r-item-name", name));
      // Where the change is on its way to release (release.ts).
      const pr = this.prFor(sel);
      const chip = chipFor(pr, this.landOf(pr));
      if (chip) top.append(el("span", `r-stage-chip ${chip.cls}`, chip.text));
      b.append(top, line);
      b.addEventListener("click", () => this.pick(sel));
      return b;
    };

    items.push(el("h3", "r-sec", "Reviewed here"));
    if (!this.jobs.length) items.push(el("p", "r-none", openers().mac ? "Nothing yet. Paste a pull request above." : "Nothing yet. Add a pull request with the plus."));
    for (const j of [...this.jobs].reverse()) {
      const line = el("span", "r-item-line");
      let dot = j.status;
      if (RUNNING.has(j.status)) {
        dot = "running";
        line.append(`${STEPS[stepOf(j.status)]?.[1] ?? j.status} · `, since(j.started));
      } else if (j.busy) {
        dot = "running";
        line.textContent = j.busy;
      } else if (j.status === "failed") line.textContent = "failed";
      else line.textContent = openSummary(j.open);
      items.push(row(`job:${j.id}`, this.title(j), line, dot));
    }

    if (this.others.length) {
      items.push(el("h3", "r-sec", "From terminals"));
      for (const o of this.others) {
        const n = Object.values(o.open).reduce((a, b) => a + b, 0);
        const line = el("span", "r-item-line", `${n ? `${n} open` : "all closed"}${o.gh ? ` · PR #${o.gh.pr}` : ""}`);
        // Failed checks in words, a red cross before them: not a bare glyph.
        if (o.gh?.fail) {
          const f = el("span", "r-fail");
          f.append(cross(), `${o.gh.fail} check${o.gh.fail === 1 ? "" : "s"} failed`);
          line.append(" · ", f);
        }
        if (o.updated) line.append(` · updated ${ago(o.updated)}`);
        items.push(row(`other:${o.id}`, o.title, line, n ? "open" : "closed"));
      }
    }

    // The workspaces' PRs no review covers: an ad hoc PR still lands, and is
    // followed here from PR to Land.
    const covered = new Set<string>();
    for (const j of this.jobs) if (j.repo && j.pr) covered.add(`https://github.com/${j.repo}/pull/${j.pr}`.toLowerCase());
    for (const o of this.others) if (o.gh?.url) covered.add(o.gh.url.toLowerCase());
    const bare = this.prs.filter((p) => !covered.has(p.url.toLowerCase()) && p.state !== "closed");
    if (bare.length) {
      items.push(el("h3", "r-sec", "Pull requests"));
      for (const p of bare) {
        const dir = p.cwd.split("/").filter(Boolean).pop() ?? p.cwd;
        items.push(row(`pr:${p.url}`, `${dir} · PR #${p.n}`, el("span", "r-item-line", p.title), p.state === "merged" ? "closed" : "open"));
      }
    }
    this.list.replaceChildren(...items);
  }

  private drawMain(force: boolean): void {
    // An open review gets the width: the list folds away unless the reader opened it.
    const folded = this.hasOpen() && !this.listShown;
    this.root.classList.toggle("folded", folded);
    this.side.hidden = folded;
    const sel = this.selected;
    const job = sel?.startsWith("job:") ? this.jobs.find((j) => `job:${j.id}` === sel) : undefined;
    const other = sel?.startsWith("other:") ? this.others.find((o) => `other:${o.id}` === sel) : undefined;
    const prRow = sel?.startsWith("pr:") ? this.prFor(sel) : null;
    const relPr = this.prFor(sel);
    const relLand = this.landOf(relPr);

    // The page is drawn once per review and kept: moving or redrawing an
    // iframe reloads it, losing the reader's place. A new page posts its own
    // tools; until it does, the header shows none.
    const page = job && job.status === "ready" && job.review_id ? job.review_id : other ? other.id : "";
    if (page !== this.framed) {
      this.framed = page;
      this.frameAt = undefined;
      // A stop of another review, picked over before it loaded.
      if (!this.moving) this.frameWant = null;
      this.pageState = null;
      this.frameBox.replaceChildren();
      this.frameBox.hidden = !page;
      if (page) this.showFrame(page, job ? this.title(job) : other?.title ?? page);
    }
    this.tellLooking();

    const activeKey = job ? job.id : other ? `other:${other.id}` : "";
    const activeNotes = activeKey ? [...(this.itemNotes.get(activeKey)?.entries() ?? [])] : [];
    const key = JSON.stringify([sel, folded, this.frameDown, job, other, prRow, relPr, relLand, this.stageSel.get(sel ?? ""), this.note, this.confirm.get(job?.id ?? ""), [...(this.ticked.get(activeKey) ?? [])], activeNotes, this.moreOpen, this.findings.get(activeKey)?.rows.length, this.pageState, this.logOpen.get(job?.id ?? "")]);
    if (force || key !== this.drawn) {
      this.drawn = key;
      const draw = () => {
        if (job) this.drawJob(job);
        else if (other) this.drawOther(other);
        else if (prRow) this.drawPr(prRow);
        else this.drawEmpty();
        this.drawRail(sel, !!(job || other), relPr, relLand, !!job && (RUNNING.has(job.status) || !!job.busy));
      };
      // From nothing folded, fold one more tool into ⋯ until the row fits.
      this.fold = 0;
      draw();
      while (this.fold < FOLDS.length && this.overflows()) {
        this.fold++;
        draw();
      }
      // Every step taken and still short: only now may the title go under 12ch.
      const row = this.head.querySelector<HTMLElement>(".r-mhead-row");
      if (row && this.overflows()) row.classList.add("tight");
      // A cut title is shown whole as the ⋯ menu's first line.
      const name = row?.querySelector<HTMLElement>(".r-name");
      if (row && name) row.classList.toggle("cut", name.scrollWidth > name.clientWidth);
      this.fitWidth = this.head.clientWidth;
    }
    if (job?.status === "ready") void this.loadFindings(job);
    this.syncPicks(job, other);
  }

  /** A PR no review covers: its name, its title, and the rail. */
  private drawPr(p: PrRow): void {
    const dir = p.cwd.split("/").filter(Boolean).pop() ?? p.cwd;
    const ask = this.askItem(() => reviewAsk({ title: p.title, root: p.cwd, pr: p.n, url: p.url, state: p.state }));
    this.headOf(`${dir} · PR #${p.n}`, null, p.ws_title || "", p.url, [], { key: `pr:${p.url}`, items: [ask] });
    this.ctl.replaceChildren(el("p", "r-detail", p.title));
  }

  /** The rail under the header, and the panel for its stage in place of
   *  the review page (release.ts). Nothing without a PR to follow. */
  private drawRail(sel: string | null, hasReview: boolean, pr: PrRow | null, land: Landing | null, reviewing = false): void {
    this.railBox.replaceChildren();
    if (!sel || !pr) {
      this.stageBox.hidden = true;
      this.stageBox.replaceChildren();
      if (this.framed) this.frameBox.hidden = false;
      return;
    }
    let stage = this.stageSel.get(sel) ?? stageFor(hasReview, pr, land);
    if (stage === "review" && !hasReview) stage = "pr";
    // One filled button a view: past the Review stage the findings toggle is a
    // ghost, so the stage's own next step (Approve, Ship it, Retry) is the one.
    if (stage !== "review") for (const box of [this.root, this.head]) box.querySelectorAll(".pickbtn.primary").forEach((b) => b.classList.remove("primary"));
    const can: Record<Stage, boolean> = { review: hasReview, pr: true, merge: true, land: true };
    this.railBox.append(railEl(stagesOf(hasReview, pr, land, reviewing), stage, (s) => {
      this.stageSel.set(sel, s);
      this.render(true);
    }, can));
    // Landing and PR links follow a pane link's rules: GitHub and the web to
    // the browser, a localhost page (a preview) into the Dock.
    const open = (url: string) => void follow(url, null, undefined, (m) => (this.err.textContent = m));
    const panel = stage === "pr" ? prPanel(pr, open)
      : stage === "merge" ? mergePanel(pr, open, this.shipFor(pr), () => this.shipIt(pr), () => this.stopWatch(pr))
      : stage === "land" ? landPanel(land, pr.state === "merged", {
          open,
          act: (recipe, what) => void invoke<string>("land_act", { cwd: pr.cwd, merge: pr.merge?.sha ?? "", recipe, act: what }).then(
            (m) => { this.note = { sel, text: m }; void this.loadLanding(pr, true); this.render(true); },
            (err) => { this.note = { sel, text: `Couldn't: ${err}` }; this.render(true); }),
          log: (recipe) => invoke<string>("landing_log", { cwd: pr.cwd, merge: pr.merge?.sha ?? "", recipe }),
        })
      : null;
    this.stageBox.hidden = !panel;
    this.stageBox.replaceChildren(...(panel ? [panel] : []));
    this.frameBox.hidden = !!panel || !this.framed;
  }

  /**
   * Tells the framed page which findings and comments are picked (the Act /
   * Post set), along with any per-item GitHub notes and capabilities, so
   * cards can show interactive toggles and note editors. Works for both
   * app-run reviews (`job`) and terminal reviews (`other`).
   */
  private syncPicks(job: Job | undefined, other?: Other | undefined): void {
    const f = this.frameBox.querySelector("iframe");
    if (!this.pageState || !f || !this.pageOrigin) {
      this.sentPicks = "";
      return;
    }
    const key = job ? job.id : other ? `other:${other.id}` : "";
    const rows = key ? (this.findings.get(key)?.rows ?? []) : [];
    const threads = this.pageState.threads ?? [];
    const valid = new Set([...rows.map((r) => r.id), ...threads.map((t) => t.id)]);
    const ids = key ? [...(this.ticked.get(key) ?? [])].filter((id) => valid.has(id)) : [];
    const notes: Record<string, string> = {};
    if (key) {
      for (const [id, text] of this.itemNotes.get(key) ?? []) {
        if (text.trim() && valid.has(id)) notes[id] = text.trim();
      }
    }
    const canEdit = !!job && job.status === "ready";
    const canPost = job
      ? !!job.pr && job.status === "ready"
      : !!other?.gh && !["merged", "closed"].includes(other.gh.state.toLowerCase());
    const sig = JSON.stringify([ids, notes, canPost, canEdit]);
    if (sig === this.sentPicks) return;
    this.sentPicks = sig;
    f.contentWindow?.postMessage({ lookout: "do", op: "picks", ids, notes, canPost, canEdit }, this.pageOrigin);
  }

  /** Whether the header row has taken this step (FOLDS) to fit. */
  private folds(f: Fold): boolean {
    return FOLDS.indexOf(f) < this.fold;
  }

  /**
   * The header row is one line: it overflows when its content runs past its
   * width, or when the title is squeezed under TITLE_MIN while it still has
   * more to show.
   */
  private overflows(): boolean {
    const row = this.head.querySelector<HTMLElement>(".r-mhead-row");
    if (!row) return false;
    const name = row.querySelector<HTMLElement>(".r-name");
    const squeezed = !!name && name.scrollWidth > name.clientWidth && name.clientWidth < TITLE_MIN;
    return row.scrollWidth > row.clientWidth + 1 || squeezed;
  }

  private drawEmpty(): void {
    const msg = el("div", "r-empty");
    msg.append(el("p", "", this.jobs.length || this.others.length ? "Pick a review on the left." : "Start a review on the left: paste a pull request, or pick one of yours."));
    this.head.replaceChildren();
    this.ctl.replaceChildren(msg);
  }

  /** A ⋯ item that asks the Bosun about this review: the ask box opens
   *  under the ⋯ button, once the menu has closed (bosun_ask.ts). */
  private askItem(ctx: () => AskContext): HTMLButtonElement {
    const b = btn("Ask the Bosun…", () => {
      this.moreOpen = null;
      this.render(true);
      // The item may be gone by now: the box hangs under the ⋯ the head has after the redraw.
      const anchor = this.head.querySelector<HTMLElement>(".r-more-btn") ?? this.head;
      openAsk(anchor.getBoundingClientRect(), ctx());
    }, "r-btn quiet bosun-ask-item");
    b.title = "Ask the Bosun about this review; its branch, PR and findings go with the question";
    return b;
  }

  /**
   * The one header row: the name, its state, then what can be done, then the
   * framed page's tools (its gate pill beside the state, its View ▾ menu by
   * the ⋯). `more` is the ⋯ menu's key and items; it also takes whatever
   * the row folds (FOLDS, `this.fold` of them) when the width runs short.
   * `meta` shows inline unless there is a ⋯ menu to hold it.
   */
  private headOf(name: string, chip: HTMLElement | null, meta: string, link: string | null, buttons: HTMLElement[], more: { key: string; items: HTMLElement[] } | null = null, status: HTMLElement | null = null): void {
    const h = el("div", "r-mhead-row");
    const folds = new Set<Fold>(FOLDS.slice(0, this.fold));
    const tools = this.pageTools();
    const shown = this.listShown;
    const list = btn(shown ? "◂ Reviews" : "Reviews ▸", () => this.toggleList(), "r-btn quiet r-list-btn");
    list.setAttribute("aria-expanded", String(shown));
    list.title = shown ? "Hide the review list" : "Show the review list";
    h.append(list, this.navbar.el);
    this.drawNav();
    const n = el("h2", "r-name", name);
    n.title = meta;
    h.append(n);
    if (chip) h.append(chip);
    h.append(...tools.state);
    if (status) h.append(status);
    // What folded goes at the top of ⋯, in the row's order.
    const folded: HTMLElement[] = [];
    if (link) {
      const a = el("a", folds.has("github") ? "r-btn quiet" : "r-link", folds.has("github") ? "Open on GitHub" : "GitHub");
      a.href = link;
      a.target = "_blank";
      a.rel = "noreferrer";
      if (folds.has("github")) folded.push(a);
      else h.append(a);
    }
    // The view tools sit in one View ▾ menu; short of width they join ⋯, and
    // so does a lone one (under 900px only the keys are left): a menu of one
    // item is a click for nothing.
    const viewInMore = tools.view.length === 1 || folds.has("view");
    if (tools.view.length && viewInMore) folded.push(...tools.view);
    const items = [...folded, ...(folded.length && more?.items.length ? [el("div", "r-menu-sep")] : []), ...(more?.items ?? [])];
    const menu = items.length ? this.more(more?.key ?? "head", meta, items, name) : null;
    if (!menu) h.append(el("span", "r-meta", meta));
    const acts = el("div", "r-acts");
    acts.append(...buttons);
    if (tools.view.length && !viewInMore) acts.append(this.viewMenu(tools.view));
    if (menu) acts.append(menu);
    h.append(acts);
    this.head.replaceChildren(h);
  }

  /** Tells the framed page to act as its own button would, and hands it the keys. */
  private tell(op: string, extra: Record<string, string> = {}): void {
    const f = this.frameBox.querySelector("iframe");
    if (!f || !this.pageOrigin) return;
    f.contentWindow?.postMessage({ lookout: "do", op, ...extra }, this.pageOrigin);
    f.focus();
  }

  /**
   * The framed page's tools as the page posted them: the gate pill and live
   * state, for beside the name, and the View menu's items: Overview, Map,
   * Split and Unified, and the keyboard shortcuts, each with its key. No
   * Overview item while the page's file list shows its own Overview row
   * (o still opens it). None until the page posts them.
   */
  private pageTools(): { state: HTMLElement[]; view: HTMLElement[] } {
    const p = this.pageState;
    if (!p) return { state: [], view: [] };
    const gate = btn(p.gate.text, () => this.tell("gate"), `r-gate ${p.gate.cls}`);
    // The arrow says the pill goes somewhere: to the first blocking finding.
    if (p.gate.go) {
      const go = el("span", "r-go", "↓");
      go.setAttribute("aria-hidden", "true");
      gate.append(go);
    }
    gate.disabled = !p.gate.go;
    gate.title = p.gate.title;
    // Live (or disconnected) is only its dot at every width; the words are in the tooltip.
    const dot = p.mode.cls === "live" || p.mode.cls === "down";
    const mode = el("span", `r-mode ${p.mode.cls}${dot ? " only" : ""}`, dot ? "" : p.mode.text);
    mode.title = dot ? `${p.mode.text}. ${p.mode.title}` : p.mode.title;
    if (dot) {
      mode.setAttribute("role", "img");
      mode.setAttribute("aria-label", p.mode.text);
    }
    // A View menu item: a check while it is on, its key at the end.
    const item = (text: string, key: string, onClick: () => void, on: boolean | null = null, role = "menuitemcheckbox") => {
      const b = btn("", onClick, "r-btn quiet r-menu-tool");
      const mark = el("span", "r-check");
      if (on) mark.append(check());
      b.append(mark, el("span", "r-tool-name", text), el("kbd", "r-kbd", key));
      if (on === null) b.setAttribute("role", "menuitem");
      else {
        b.setAttribute("role", role);
        b.setAttribute("aria-checked", String(on));
      }
      return b;
    };
    const view: HTMLElement[] = [];
    if (!p.ovRow) view.push(item("Overview", "o", () => this.tell("overview"), p.overview));
    if (p.hasMap) view.push(item("Map", "m", () => this.tell("map"), p.map));
    // Too narrow for split, the page draws unified whatever is picked: no choice then.
    if (!p.auto) {
      for (const [v, label] of [["split", "Split diff"], ["unified", "Unified diff"]]) view.push(item(label, "v", () => this.tell("layout", { layout: v }), p.layout === v, "menuitemradio"));
    }
    view.push(item("Keyboard shortcuts", "?", () => this.tell("keys"), p.keys));
    return { state: [gate, mode], view };
  }

  /** The View ▾ menu: how the framed page shows the diff, each tool with its key. */
  private viewMenu(items: HTMLElement[]): HTMLElement {
    const b = el("button", "r-btn quiet r-view-btn", "View ▾");
    b.title = "Overview, map, split or unified, and keys (o, m, v, ?)";
    return this.menu("view", b, items);
  }

  /**
   * A small menu for what is used less: the review's settings, Re-review,
   * Remove, and what the row folded. `name` is the title, the menu's first
   * line while the row cuts it (review.css .cut).
   */
  private more(key: string, meta: string, items: HTMLElement[], name = ""): HTMLElement {
    const b = el("button", "r-btn quiet r-more-btn");
    b.append(dots());
    b.setAttribute("aria-label", "More");
    return this.menu(key, b, items, meta, name ? [el("p", "r-menu-title", name)] : []);
  }

  /**
   * A button that opens a small menu under it. One menu is open at a time,
   * `this.moreOpen` holding its key; a click elsewhere or Escape closes it.
   * `top` goes above the items and stays open while used: the findings
   * panel's picker. That panel is a dialog (`role`), not a menu, since it
   * holds checkboxes; `cls` and `label` name it. Opening focuses the first
   * thing in it that can act.
   */
  private menu(key: string, b: HTMLButtonElement, items: HTMLElement[], meta = "", top: HTMLElement[] = [], opts: { role?: "menu" | "dialog"; cls?: string; label?: string } = {}): HTMLElement {
    const wrap = el("div", "r-more");
    const open = this.moreOpen === key;
    const role = opts.role ?? "menu";
    b.type = "button";
    b.setAttribute("aria-haspopup", role);
    b.setAttribute("aria-expanded", String(open));
    b.addEventListener("click", () => {
      // The current state, not the one drawn: the menu may have closed in place.
      this.moreOpen = this.moreOpen === key ? null : key;
      this.render(true);
      if (this.moreOpen) this.head.querySelector<HTMLElement>(".r-menu :is(button, input, a):not(:disabled)")?.focus();
    });
    wrap.append(b);
    if (open) {
      const m = el("div", `r-menu${opts.cls ? ` ${opts.cls}` : ""}`);
      m.setAttribute("role", role);
      if (opts.label) m.setAttribute("aria-label", opts.label);
      m.append(...top);
      if (meta) m.append(el("p", "r-menu-meta", meta));
      for (const it of items) {
        if (it.classList.contains("r-menu-sep")) {
          it.setAttribute("role", "separator");
          m.append(it);
          continue;
        }
        // A View item says itself whether it is a checkbox or radio.
        if (!it.getAttribute("role") && role === "menu") it.setAttribute("role", "menuitem");
        // Closed before the item acts; redrawn after, for an item that draws nothing.
        it.addEventListener("click", () => {
          this.moreOpen = null;
          queueMicrotask(() => this.render(true));
        }, { capture: true });
        m.append(it);
      }
      wrap.append(m);
    }
    // Not the document's Escape, which hides the whole window.
    wrap.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !this.moreOpen) return;
      e.stopPropagation();
      this.moreOpen = null;
      this.render(true);
    });
    return wrap;
  }

  private drawOther(o: Other): void {
    const dir = o.root.split("/").filter(Boolean).pop() ?? o.root;
    const g = o.gh;
    const key = `other:${o.id}`;
    // The framed page's PR strip owns the PR's number, state and checks:
    // the meta says only where the review came from, and when. The branch
    // once: not again when the title already names it.
    const branch = o.branch && !o.title.includes(o.branch) ? ` · ${o.branch}` : "";
    const meta = `from a terminal · ${dir}${branch}${o.updated ? ` · updated ${ago(o.updated)}` : ""}`;
    const buttons: HTMLElement[] = [];
    const below: HTMLElement[] = [];
    const got = this.findings.get(key);
    const postedIds = new Set(this.framed === o.id ? (this.pageState?.postedIds ?? []) : []);
    const rows = (got?.rows ?? []).filter((f) => !f.github?.postedAt && !postedIds.has(f.id));
    const threads = this.framed === o.id ? (this.pageState?.threads ?? []).filter((t) => !t.posted && !postedIds.has(t.id)) : [];
    const postableCount = rows.length + threads.length;
    // A linked review posts from here, as a pasted one does; edits and fixes
    // stay with the session that opened it. No Findings menu while none is
    // left to post, nor on a merged or closed PR: it takes nothing more.
    const ended = !!g && ["merged", "closed"].includes(g.state.toLowerCase());
    if (g && postableCount > 0 && !ended) {
      const validIds = new Set([...rows.map((r) => r.id), ...threads.map((t) => t.id)]);
      const ticked = this.ticked.get(key) ?? new Set<string>();
      const picked = [...ticked].filter((id) => validIds.has(id));
      const n = picked.length;
      const busy = this.posting === o.id;
      const toggle = el("button", `r-btn pickbtn${n ? " primary" : ""}`, `Findings${n ? ` · ${n} picked` : ""} ▾`);
      toggle.title = "Pick findings or comments to post as one review on the pull request";
      const post = btn(busy ? "Posting…" : "Post comments…", () => {
        this.openPostDialog({
          key,
          repo: g.repo,
          pr: g.pr,
          rows: got?.rows ?? [],
          busy,
          onPost: (ids, intro, notes) => void this.postOther(o, ids, intro, notes),
        });
      }, "r-btn quiet");
      post.disabled = busy;
      post.title = n ? `Review and post ${n} picked on PR #${g.pr}` : `Choose comments and add commentary for PR #${g.pr}`;
      const sep = el("div", "r-menu-sep");
      sep.setAttribute("role", "separator");
      buttons.push(this.menu(`find:${key}`, toggle, [post], "", rows.length ? [this.picker(key, rows, ticked, busy), sep] : [], { role: "dialog", cls: "r-find-panel", label: "Findings" }));
    }
    const ask = this.askItem(() => reviewAsk({
      title: o.title, root: o.root, branch: o.branch, repo: g?.repo, pr: g?.pr, url: g?.url, state: g?.state, open: o.open,
    }));
    this.headOf(o.title, null, meta, g?.url || null, buttons, { key, items: openers().mac ? [ask, this.besideItem(o.id, o.title)] : [ask] });
    // The detail line says what can be done, as the Findings menu can do it.
    const parts = [openSummary(o.open)];
    if (g?.stale) parts.push(`${g.stale} stale`);
    let say: string;
    if (!g) say = `${parts.join(" · ")}. Not linked to a pull request: edit, fix and post from the session that opened it.`;
    else if (ended) say = `${parts.join(" · ")}. PR #${g.pr} is ${g.state.toLowerCase()}: nothing more goes to GitHub. Edit and fix from the session that opened it.`;
    else if (rows.length) say = `${parts.join(" · ")}. ${rows.length} finding${rows.length === 1 ? "" : "s"} not on GitHub: post ${rows.length === 1 ? "it" : "them"} from Findings ▾. Edit and fix from the session that opened it.`;
    else {
      if (got?.loaded && Object.values(o.open).some((c) => c > 0)) parts.push("all posted");
      say = `${parts.join(" · ")}. Edit and fix from the session that opened it.`;
    }
    this.ctl.replaceChildren(el("p", "r-detail", say), ...this.noteFor(key), ...below);
    if (g) void this.loadOtherFindings(o);
  }

  /** The note for review `sel`, if it has one: its words, a link, and a command with Copy. */
  private noteFor(sel: string): HTMLElement[] {
    const n = this.note;
    if (!n || n.sel !== sel) return [];
    const p = el("p", "r-note", n.text);
    if (n.link) {
      const a = el("a", "r-link", "↗");
      a.href = n.link;
      a.target = "_blank";
      a.rel = "noreferrer";
      a.setAttribute("aria-label", "Open on GitHub");
      p.append(" ", a);
    }
    if (n.code) {
      const code = n.code;
      const copy = btn("Copy", () => {
        void navigator.clipboard.writeText(code).then(() => (copy.textContent = "Copied"), (e) => (this.err.textContent = String(e)));
      }, "r-btn quiet r-copy");
      p.append(" ", el("code", "r-code", code), " ", copy);
    }
    return [p];
  }

  private async loadOtherFindings(o: Other): Promise<void> {
    const key = `other:${o.id}`;
    const stamp = `${o.updated}|${JSON.stringify(o.open)}|${o.gh?.unposted}`;
    if (this.findings.get(key)?.key === stamp) return;
    this.findings.set(key, { key: stamp, rows: this.findings.get(key)?.rows ?? [] });
    try {
      const all = await invoke<Finding[]>("review_other_findings", { id: o.id });
      if (this.findings.get(key)?.key !== stamp) return;
      this.findings.set(key, { key: stamp, rows: all.filter((f) => f.status !== "resolved" && f.status !== "dismissed"), loaded: true });
      this.render(true);
    } catch (e) {
      this.err.textContent = String(e);
    }
  }

  private async postOther(o: Other, ids: string[], intro = "", notes: Record<string, string> = {}): Promise<void> {
    this.err.textContent = "";
    this.posting = o.id;
    this.render(true);
    try {
      const res = await invoke<{ url: string; posted: number }>("review_other_post", { id: o.id, ids, intro, notes });
      const key = `other:${o.id}`;
      this.ticked.delete(key);
      this.postIntro.delete(key);
      this.itemNotes.delete(key);
      this.findings.delete(key);
      const pr = o.gh ? ` to PR #${o.gh.pr}` : "";
      const n = typeof res?.posted === "number" ? res.posted : ids.length;
      const url = typeof res?.url === "string" ? res.url : "";
      this.note = { sel: key, text: `Posted ${n} comment${n === 1 ? "" : "s"}${pr}`, link: /^https:\/\/github\.com\//.test(url) ? url : undefined };
    } catch (e) {
      this.err.textContent = String(e);
    }
    this.posting = "";
    await this.loadOthers();
  }

  private drawJob(j: Job): void {
    const running = RUNNING.has(j.status);
    // A finished review shows the gate's verdict, the word the page uses.
    const state = j.busy ? "running" : running ? "running" : j.status === "ready" ? verdict(j.open) : j.status;
    // Framed, the page's gate pill carries the verdict and its counts: no
    // second one here. Unframed or down, this chip says both.
    const framed = j.status === "ready" && !!j.review_id && this.frameDown !== j.review_id;
    const chip = state === "blocked" || state === "pass" ? (framed ? null : el("span", `r-chip ${state}`, `${state} · ${openCount(j.open)}`)) : el("span", `r-chip ${state}`, j.busy || (running ? "reviewing" : state));
    if (chip && !framed && (state === "blocked" || state === "pass")) chip.title = openSummary(j.open);
    const meta = `${j.depth} · ${j.model || "default model"}${j.reviewer === "panel" ? " · panel" : ""}${j.base ? ` · against ${j.base}` : ""}`;
    // The ⋯ menu: Re-review and Remove once it is idle, and the log any time.
    const items: HTMLButtonElement[] = [];
    if (!running && !j.busy) {
      const again = btn("Re-review", () => void this.start(j.input, j.depth, j.model, j.reviewer || "agent", j), "r-btn quiet");
      again.title = "Review it again from its latest commit. This replaces this run and its worktree.";
      const remove = btn("Remove", () => {
        this.confirm.set(j.id, "remove");
        this.render(true);
      }, "r-btn quiet");
      items.push(again, remove);
    }
    if (j.log.length) {
      const log = btn(`Log (${j.log.length})`, () => {
        this.logOpen.set(j.id, true);
        this.render(true);
      }, "r-btn quiet");
      log.title = "What the review did, step by step";
      items.push(log);
    }
    items.push(this.askItem(() => reviewAsk({
      title: this.title(j), repo: j.repo, branch: j.branch, pr: j.pr,
      url: j.repo && j.pr ? `https://github.com/${j.repo}/pull/${j.pr}` : null, open: j.open,
    })));
    if (j.review_id && openers().mac) items.push(this.besideItem(j.review_id, this.title(j)));
    const more = { key: j.id, items };
    // A fix or post underway says what it is doing on the header row.
    let status: HTMLElement | null = null;
    if (j.busy) {
      status = el("span", "r-now r-busy", j.activity || "starting");
      status.title = `${j.busy}: ${j.activity || "starting"}`;
    }
    const link = j.repo ? `https://github.com/${j.repo}${j.pr ? `/pull/${j.pr}` : j.branch ? `/tree/${j.branch}` : j.commit ? `/commit/${j.commit}` : ""}` : null;
    const acts = !running && j.status !== "failed" ? this.actions(j) : { buttons: [], below: [] };
    this.headOf(this.title(j), chip, meta, link, acts.buttons, more, status);

    const parts: HTMLElement[] = [];
    if (this.confirm.get(j.id) === "remove") {
      const changed = j.dirty ? Math.max(j.changed ?? 0, 1) : 0;
      const commits = j.ahead > 0 && !j.pushed ? j.ahead : 0;
      const edits = changed ? ` Uncommitted edits to ${changed} file${changed === 1 ? "" : "s"} are deleted.` : "";
      const unpushed = commits ? ` Its ${commits} unpushed commit${commits === 1 ? " is" : "s are"} lost.` : "";
      parts.push(this.confirmBox(j.id, `Remove this review and its worktree?${edits}${unpushed}`, "Remove", () => void this.remove(j, changed, commits, false)));
    } else if (this.confirm.get(j.id) === "remove-unreadable") {
      parts.push(this.confirmBox(j.id, "Git couldn't read this review's worktree, so what it holds is unknown. Remove the review and delete the worktree anyway, with whatever is in it?", "Delete anyway", () => void this.remove(j, 0, 0, true)));
    } else if (this.confirm.get(j.id) === "orphan") {
      const c = el("div", "r-confirm");
      c.append(
        el("span", "", "An agent from the last session is still running in this worktree."),
        btn("Stop old agent", () => {
          this.confirm.set(j.id, "stop-orphan");
          this.render(true);
        }, "r-btn primary"),
        btn("Cancel", () => {
          this.confirm.delete(j.id);
          this.render(true);
        }, "r-btn quiet"),
      );
      parts.push(c);
    } else if (this.confirm.get(j.id) === "stop-orphan") {
      parts.push(this.confirmBox(j.id, "Stop the agent still running from the last session in this worktree?", "Stop it", () => void this.stopOrphan(j)));
    }
    if (running) parts.push(this.progress(j));
    else if (j.status === "failed") {
      parts.push(el("p", "r-detail bad", j.detail || "it failed"));
      parts.push(el("p", "r-detail", "Re-review runs it again from the start."));
    } else parts.push(...acts.below);
    if (j.log.length && this.logOpen.get(j.id)) parts.push(this.logBox(j));
    this.ctl.replaceChildren(...parts);
  }

  /** The steps of a running review, the current one timed. */
  private progress(j: Job): HTMLElement {
    const box = el("div", "r-progress");
    const at = stepOf(j.status);
    const ol = el("ol", "r-steps");
    STEPS.forEach(([, label], i) => {
      const li = el("li", i < at ? "done" : i === at ? "now" : "todo");
      const mark = el("span", "r-mark");
      if (i < at) mark.append(check());
      li.append(mark, el("span", "r-step", label));
      if (i === at) li.append(since(j.stage_at || j.started));
      ol.append(li);
    });
    const total = el("p", "r-detail");
    total.append("Running for ", since(j.started), `. ${j.depth.charAt(0).toUpperCase()}${j.depth.slice(1)} depth reviews often take several minutes.`);
    const now = el("p", "r-now", j.activity || j.detail);
    box.append(ol, now, total);
    return box;
  }

  /** The log, opened from the ⋯ menu; closed until asked for (a failed run says why above it). */
  private logBox(j: Job): HTMLElement {
    const box = el("div", "r-log");
    const head = el("div", "r-log-head");
    head.append(el("span", "", `Log (${j.log.length})`), btn("Close", () => {
      this.logOpen.delete(j.id);
      this.render(true);
    }, "r-btn quiet"));
    const pre = el("pre", "", j.log.join("\n"));
    box.append(head, pre);
    // Newest at the bottom, in view.
    requestAnimationFrame(() => (pre.scrollTop = pre.scrollHeight));
    return box;
  }

  /** Asks where the intent server is each time: it can come back on a new port. */
  private showFrame(rid: string, title: string): void {
    const down = (why: string) => {
      if (this.framed !== rid) return;
      // No gate pill to read: the header shows the verdict again.
      if (this.frameDown !== rid) {
        this.frameDown = rid;
        this.pageState = null;
        this.render(true);
      }
      // Plain words on the page; what went wrong goes in the tooltip and console.
      console.warn(`lookout: review ${rid} not framed: intent server down (${why})`);
      const p = el("p", "r-detail bad", "This review isn't available right now. ");
      p.title = `The intent server is down (${why}).`;
      p.append(btn("Retry", () => this.showFrame(rid, title), "r-btn quiet"));
      this.frameBox.replaceChildren(p);
    };
    openers().pages().then((s) => {
      if (!s.up || !s.origin) return down(s.reason ?? "no answer");
      if (this.framed !== rid) return;
      this.pageOrigin = new URL(s.origin).origin;
      if (this.frameDown === rid) {
        this.frameDown = "";
        this.render(true);
      }
      const f = el("iframe");
      // embed=app: the page leaves the title to this tab's header.
      f.src = s.origin + (this.frameWant?.path ?? `/review/${encodeURIComponent(rid)}?embed=app`);
      f.title = title;
      this.frameBox.replaceChildren(f);
    }, (e) => down(String(e)));
  }

  /**
   * The header's one control for findings, "N open ▾" ("N open · M picked
   * ▾" once some are picked), and what goes under the header row. N is the
   * set the gate pill counts ("blocked · N open"): every finding not
   * resolved or dismissed. It
   * opens one panel: the picker on top (Pick all, Blockers and majors,
   * Clear, then the list), and below it Edit, Fix with commits and Post
   * comments, acting on the picks, and Push. It is the header's one filled
   * primary only while something is picked; otherwise outlined.
   */
  private actions(j: Job): { buttons: HTMLElement[]; below: HTMLElement[] } {
    const out: HTMLElement[] = [];
    const rows = this.findings.get(j.id)?.rows ?? [];
    const postedIds = new Set(j.review_id && j.review_id === this.framed ? (this.pageState?.postedIds ?? []) : []);
    const threads = (j.review_id && j.review_id === this.framed ? (this.pageState?.threads ?? []) : []).filter((t) => !t.posted && !postedIds.has(t.id));
    const validIds = new Set([...rows.map((r) => r.id), ...threads.map((t) => t.id)]);
    const ticked = this.ticked.get(j.id) ?? new Set<string>();
    const picked = [...ticked].filter((id) => validIds.has(id));
    const pickedFindings = picked.filter((id) => id.startsWith("f"));
    const n = picked.length;
    const total = rows.length;
    const busy = !!j.busy;
    const canPush = j.ahead > 0 || j.dirty;

    if (j.cross) out.push(el("p", "r-detail bad", "From a fork: its code is untrusted. Editing and fixing run an agent over it; read the diff before trusting a result."));

    // The same word and set as the gate pill: "N open"; its tooltip gives
    // the breakdown by severity, as the pill's does. Short of width, an icon and "M/N".
    const bySev: Record<string, number> = {};
    for (const f of rows) bySev[f.severity] = (bySev[f.severity] ?? 0) + 1;
    const totalPickable = total + threads.length;
    const words = total
      ? `${total} open${n ? ` · ${n} picked` : ""}`
      : threads.length
        ? `${threads.length} comment${threads.length === 1 ? "" : "s"}${n ? ` · ${n} picked` : ""}`
        : "No open findings";
    const short = this.folds("findings");
    const toggle = el("button", `r-btn pickbtn${n ? " primary" : ""}${short ? " short" : ""}`);
    if (short) {
      toggle.append(listIcon(), `${n ? `${n}/${totalPickable}` : totalPickable} ▾`);
      toggle.setAttribute("aria-label", words);
    } else toggle.textContent = `${words} ▾`;
    toggle.disabled = !total && !canPush && !(threads.length && j.pr);
    const titlePrefix = total
      ? `${openSummary(bySev)}. `
      : threads.length
        ? `${threads.length} unposted comment${threads.length === 1 ? "" : "s"}. `
        : "";
    const titleAct = n
      ? (total ? `Edit, fix or post the ${n} picked, or pick others` : `Post the ${n} picked comment${n === 1 ? "" : "s"}`)
      : total
        ? "Pick findings to edit, fix or post"
        : (threads.length && j.pr)
          ? "Post comments to GitHub"
          : canPush
            ? "Push the fixes' commits"
            : "";
    toggle.title = titlePrefix + titleAct;

    const acts: HTMLButtonElement[] = [];
    const none = "Pick findings first";
    const edit = btn("Edit", () => void this.run(j, "review_fix", { ids: pickedFindings, commit: false }), "r-btn quiet");
    edit.title = pickedFindings.length ? `The reviewer's session changes files in the worktree for the ${pickedFindings.length} picked. Nothing is committed.` : none;
    const fix = btn("Fix with commits", () => void this.run(j, "review_fix", { ids: pickedFindings, commit: true }), "r-btn quiet");
    fix.title = pickedFindings.length ? "Same, one commit per fix. Nothing is pushed." : none;
    const post = btn("Post comments", () => this.openPostForJob(j, rows), "r-btn quiet");
    post.title = !j.pr ? j.commit ? "A commit has no pull request" : "This branch has no open pull request" : n ? `Review commentary and post ${n} picked on PR #${j.pr}` : `Choose comments and add commentary for PR #${j.pr}`;
    edit.disabled = fix.disabled = busy || !pickedFindings.length;
    post.disabled = busy || !j.pr || (!total && !threads.length);
    if (total) acts.push(edit, fix, post);
    else if (threads.length && j.pr) acts.push(post);
    if (canPush) {
      const push = btn(`Push ${j.ahead} commit${j.ahead === 1 ? "" : "s"}`, () => {
        this.confirm.set(j.id, "push");
        this.render(true);
      }, "r-btn quiet");
      push.disabled = busy || j.cross || !j.branch || j.dirty || !j.ahead || j.pushed;
      push.title = !j.branch ? "A review of one commit: the fixes stay local" : j.cross ? "A pull request from a fork: the fixes stay local" : j.dirty ? "Uncommitted edits: commit them with Fix, or leave them" : `To ${j.branch}`;
      acts.push(push);
    }
    const top: HTMLElement[] = [];
    if (total) {
      const sep = el("div", "r-menu-sep");
      sep.setAttribute("role", "separator");
      top.push(this.picker(j.id, rows, ticked, busy), sep, el("p", "r-menu-meta", n ? `Acts on the ${n} picked` : "Pick findings to act on them"));
    }
    const bar = [this.menu(`find:${j.id}`, toggle, acts, "", top, { role: "dialog", cls: "r-find-panel", label: "Findings" })];

    const state: string[] = [];
    if (j.ahead) state.push(`${j.ahead} local commit${j.ahead === 1 ? "" : "s"}${j.pushed ? " (pushed)" : ""}`);
    if (j.dirty) state.push("uncommitted edits in the worktree");
    if (j.posted) state.push("comments posted");
    if (state.length) out.push(el("p", "r-detail", state.join(" · ")));
    if (j.posted) {
      const a = el("a", "r-link", j.posted);
      a.href = j.posted;
      a.target = "_blank";
      a.rel = "noreferrer";
      out.push(a);
    }

    const pending = this.confirm.get(j.id);
    if (pending === "push") {
      const say = `Push ${j.ahead} commit${j.ahead === 1 ? "" : "s"} to ${j.repo}:${j.branch}? It is never forced. Read the diff in the review first.`;
      out.push(this.confirmBox(j.id, say, "Push", () => void this.run(j, "review_push", {})));
    }
    return { buttons: bar, below: out };
  }

  /**
   * The top of the findings panel: quick picks by severity, then the list.
   * A pick redraws the header with the panel still open, and gives the focus
   * back to what was clicked.
   */
  private picker(key: string, rows: Finding[], ticked: Set<string>, busy: boolean): HTMLElement {
    const box = el("div", "r-picker");
    const refocus = (sel: string) => this.head.querySelector<HTMLElement>(`.r-find-panel ${sel}`)?.focus();
    const set = (ids: string[], which: string) => {
      this.ticked.set(key, new Set(ids));
      this.render(true);
      refocus(`[data-quick="${which}"]`);
    };
    const quick = el("div", "r-quick");
    const q = (label: string, which: string, ids: () => string[]) => {
      const b = btn(label, () => set(ids(), which), "r-btn quiet");
      b.dataset.quick = which;
      b.disabled = busy;
      return b;
    };
    quick.append(
      q("Pick all", "all", () => rows.map((f) => f.id)),
      q("Blockers and majors", "bm", () => rows.filter((f) => f.severity === "blocker" || f.severity === "major").map((f) => f.id)),
      q("Clear", "none", () => []),
    );
    box.append(quick);
    const ul = el("ul", "r-findings");
    for (const f of rows) {
      const li = el("li");
      const cb = el("input");
      cb.type = "checkbox";
      cb.checked = ticked.has(f.id);
      cb.disabled = busy;
      cb.dataset.fid = f.id;
      cb.setAttribute("aria-label", `${f.severity}: ${f.summary}`);
      cb.addEventListener("change", () => {
        const t = this.ticked.get(key) ?? new Set<string>();
        if (cb.checked) t.add(f.id);
        else t.delete(f.id);
        this.ticked.set(key, t);
        this.render(true);
        refocus(`input[data-fid="${CSS.escape(f.id)}"]`);
      });
      const label = el("label");
      label.title = `${f.file}:${f.line}: ${f.summary}`;
      // Chip and place lead the first line; the title flows after them and
      // wraps to a second line (clamped), so it is not cut mid-word.
      const text = el("span", "r-find-text");
      text.append(el("span", `r-sev ${f.severity}`, f.severity), " ", el("span", "r-loc", `${f.file.split("/").pop()}:${f.line}`), " ", el("span", "r-sum", f.summary));
      label.append(cb, text);
      li.append(label);
      ul.append(li);
    }
    box.append(ul);
    return box;
  }

  /**
   * Native modal `<dialog>` for posting a review to GitHub: lets you add
   * top-level review commentary, toggle which findings/comments are sent,
   * add per-comment notes (synced live with the diff cards), and preview the
   * exact GitHub Markdown before sending.
   */
  private openPostDialog(opts: {
    key: string;
    repo: string;
    pr: number;
    rows: Finding[];
    busy: boolean;
    onPost: (ids: string[], intro: string, notes: Record<string, string>) => void;
  }): void {
    this.postDialog?.close();
    this.postDialog?.remove();
    this.postDialog = null;

    const { key, repo, pr, rows, busy, onPost } = opts;
    const postedIds = new Set(this.pageState?.postedIds ?? []);
    const staleMap = this.pageState?.stale ?? {};
    const alreadyPosted = rows.filter((f) => !!f.github?.postedAt || postedIds.has(f.id)).length;
    type PostCandidate = PostPreviewItem & { kind: "finding" | "comment"; stale: boolean };
    const candidates: PostCandidate[] = [
      ...rows
        .filter((f) => !f.github?.postedAt && !postedIds.has(f.id))
        .map((f) => ({
          id: f.id,
          kind: "finding" as const,
          file: f.file,
          line: f.line,
          severity: f.severity,
          category: f.category,
          verdict: f.verdict,
          summary: f.summary,
          short_summary: f.short_summary,
          failure_scenario: f.failure_scenario,
          stale: !!staleMap[f.id],
        })),
      ...(this.pageState?.threads ?? [])
        .filter((t) => !t.posted && !postedIds.has(t.id))
        .map((t) => ({
          id: t.id,
          kind: "comment" as const,
          file: t.file,
          line: t.line,
          severity: "comment",
          summary: t.summary,
          stale: !!t.stale || !!staleMap[t.id],
        })),
    ];

    const dialog = document.createElement("dialog");
    dialog.className = "r-post-dialog";
    dialog.setAttribute("closedby", "any");
    dialog.setAttribute("aria-labelledby", "r-post-title");
    this.postDialog = dialog;

    // Progressive-enhancement light dismiss where `closedby="any"` is unsupported.
    if (!("closedBy" in HTMLDialogElement.prototype)) {
      const outside = (e: PointerEvent) => {
        const r = dialog.getBoundingClientRect();
        return e.clientX < r.left || e.clientX > r.right || e.clientY < r.top || e.clientY > r.bottom;
      };
      let pressedOutside = false;
      dialog.addEventListener("pointerdown", (e) => {
        pressedOutside = outside(e);
      });
      dialog.addEventListener("pointerup", (e) => {
        if (pressedOutside && outside(e)) dialog.close();
      });
    }
    // Keep Escape inside the modal from triggering the window-level hide handler.
    dialog.addEventListener("keydown", (e) => {
      if (e.key === "Escape") e.stopPropagation();
    });
    dialog.addEventListener("close", () => {
      dialog.returnValue = "";
      if (this.postDialog === dialog) this.postDialog = null;
      dialog.remove();
      this.render(true);
    });

    const expandedNotes = new Set<string>(
      [...(this.itemNotes.get(key)?.entries() ?? [])].filter(([, v]) => !!v.trim()).map(([id]) => id),
    );
    const getTicked = () => {
      let t = this.ticked.get(key);
      if (!t) {
        t = new Set<string>();
        this.ticked.set(key, t);
      }
      return t;
    };
    const getNotes = () => {
      let m = this.itemNotes.get(key);
      if (!m) {
        m = new Map<string, string>();
        this.itemNotes.set(key, m);
      }
      return m;
    };
    const selectedItems = () => {
      const t = getTicked();
      return candidates.filter((c) => t.has(c.id));
    };

    const head = el("header", "r-post-head");
    const titleWrap = el("div", "r-post-title-wrap");
    const h1 = el("h1", "r-post-title", "Post review to GitHub");
    h1.id = "r-post-title";
    const prBadge = el("span", "r-post-pr", `${repo} #${pr}`);
    titleWrap.append(ghMark(), h1, prBadge);
    const closeBtn = btn("×", () => dialog.close(), "r-btn quiet r-post-close");
    closeBtn.setAttribute("aria-label", "Close");
    head.append(titleWrap, closeBtn);

    const body = el("div", "r-post-body");

    // 1. Top-level commentary
    const introSec = el("div", "r-post-sec");
    const introLabel = el("label", "r-post-label", "Review commentary ");
    introLabel.htmlFor = "r-post-intro";
    introLabel.append(el("span", "r-post-opt", "(optional — appears at the top of your GitHub review)"));
    const introTa = el("textarea", "r-post-textarea");
    introTa.id = "r-post-intro";
    introTa.rows = 3;
    introTa.autofocus = true;
    introTa.placeholder = "Add an overall note for the pull request author…";
    introTa.value = this.postIntro.get(key) ?? "";
    introSec.append(introLabel, introTa);

    // 2. Comments checklist + per-item notes
    const itemsSec = el("div", "r-post-sec");
    const itemsBar = el("div", "r-post-bar");
    const itemsCount = el("span", "r-post-label");
    const quickBar = el("div", "r-post-quick");
    itemsBar.append(itemsCount, quickBar);
    const listEl = el("ul", "r-post-list");
    itemsSec.append(itemsBar, listEl);
    if (alreadyPosted > 0) {
      itemsSec.append(el("p", "r-post-sub", `${alreadyPosted} open finding${alreadyPosted === 1 ? "" : "s"} already posted to GitHub and excluded.`));
    }

    // 3. Collapsible Markdown preview
    const previewDetails = el("details", "r-post-preview");
    const previewSum = el("summary", "", "Preview GitHub Markdown");
    const previewBody = el("div", "r-post-preview-body");
    previewDetails.append(previewSum, previewBody);

    body.append(introSec, itemsSec, previewDetails);

    // 4. Footer
    const foot = el("footer", "r-post-foot");
    const footNote = el("span", "r-post-foot-note", `Posts as one review on PR #${pr} · notifies watchers`);
    const footActs = el("div", "r-post-foot-acts");
    const cancelBtn = btn("Cancel", () => dialog.close(), "r-btn quiet");
    const sendBtn = btn("Post", () => {
      const sel = selectedItems();
      if (!sel.length) return;
      const notesObj: Record<string, string> = {};
      const m = getNotes();
      for (const c of sel) {
        const t = (m.get(c.id) ?? "").trim();
        if (t) notesObj[c.id] = t;
      }
      const intro = (this.postIntro.get(key) ?? "").trim();
      dialog.close("post");
      onPost(sel.map((c) => c.id), intro, notesObj);
    }, "r-btn primary");
    footActs.append(cancelBtn, sendBtn);
    foot.append(footNote, footActs);

    dialog.append(head, body, foot);

    const drawPreview = () => {
      if (!previewDetails.open) return;
      const sel = selectedItems();
      if (!sel.length) {
        previewBody.replaceChildren(el("p", "r-post-sub", "Select at least one comment above to preview what will be posted."));
        return;
      }
      const intro = this.postIntro.get(key) ?? "";
      const notes = getNotes();
      const blocks: HTMLElement[] = [
        el("div", "r-prev-head", "Top-level review comment"),
        el("pre", "r-prev-md", formatReviewBodyPreview(sel, intro)),
        el("div", "r-prev-head", `Inline comments (${sel.length})`),
      ];
      for (const c of sel) {
        const card = el("div", "r-prev-card");
        card.append(
          el("div", "r-prev-loc", `${c.file}:${c.line}`),
          el("pre", "r-prev-md", formatCommentPreview(c, notes.get(c.id) ?? "")),
        );
        blocks.push(card);
      }
      previewBody.replaceChildren(...blocks);
    };

    const drawFooter = () => {
      const sel = selectedItems();
      const n = sel.length;
      itemsCount.textContent = candidates.length
        ? `Comments to send (${n} of ${candidates.length})`
        : "No unposted comments";
      sendBtn.textContent = busy ? "Posting…" : n ? `Post ${n} comment${n === 1 ? "" : "s"}` : "Post";
      sendBtn.disabled = busy || n === 0;
      drawPreview();
    };

    const drawList = () => {
      const t = getTicked();
      const notes = getNotes();
      if (!candidates.length) {
        listEl.replaceChildren(el("li", "r-post-empty", "Everything open on this review is already posted to GitHub."));
        drawFooter();
        return;
      }
      const lis: HTMLElement[] = [];
      for (const c of candidates) {
        const on = t.has(c.id);
        const noteVal = notes.get(c.id) ?? "";
        const li = el("li", `r-post-item${on ? " on" : ""}`);
        const row = el("div", "r-post-item-row");
        const cb = el("input");
        cb.type = "checkbox";
        cb.checked = on;
        cb.disabled = busy;
        cb.setAttribute("aria-label", `${c.severity ?? "comment"}: ${c.summary}`);
        cb.addEventListener("change", () => {
          if (cb.checked) t.add(c.id);
          else t.delete(c.id);
          li.classList.toggle("on", cb.checked);
          drawFooter();
          this.render(true);
        });
        const label = el("label", "r-post-item-label");
        label.title = `${c.file}:${c.line}: ${c.summary}`;
        const text = el("span", "r-find-text");
        const sevCls = c.kind === "comment" ? "comment" : (c.severity || "minor");
        text.append(
          el("span", `r-sev ${sevCls}`, c.kind === "comment" ? "comment" : (c.severity || "finding")),
          " ",
          el("span", "r-loc", `${c.file.split("/").pop()}:${c.line}`),
          ...(c.stale ? [" ", el("span", "r-post-stale", "stale")] : []),
          " ",
          el("span", "r-sum", c.summary),
        );
        label.append(cb, text);
        const noteOpen = expandedNotes.has(c.id);
        const noteBtn = btn(noteVal.trim() ? "Note" : "+ Note", () => {
          if (expandedNotes.has(c.id)) expandedNotes.delete(c.id);
          else expandedNotes.add(c.id);
          drawList();
          if (expandedNotes.has(c.id)) listEl.querySelector<HTMLTextAreaElement>(`[data-note-for="${CSS.escape(c.id)}"]`)?.focus();
        }, `r-btn quiet r-post-note-btn${noteVal.trim() ? " has" : ""}`);
        noteBtn.setAttribute("aria-expanded", String(noteOpen));
        noteBtn.title = noteVal.trim() ? "Edit your commentary for this comment" : "Add personal commentary to this comment";
        row.append(label, noteBtn);
        li.append(row);

        if (noteOpen) {
          const noteWrap = el("div", "r-post-note-wrap");
          const ta = el("textarea", "r-post-note-input");
          ta.dataset.noteFor = c.id;
          ta.rows = 2;
          ta.placeholder = "Add your commentary to appear with this comment on GitHub…";
          ta.value = noteVal;
          ta.addEventListener("input", () => {
            const v = ta.value;
            let autoPicked = false;
            if (v.trim()) {
              notes.set(c.id, v);
              if (!t.has(c.id)) {
                t.add(c.id);
                cb.checked = true;
                li.classList.add("on");
                autoPicked = true;
              }
            } else notes.delete(c.id);
            noteBtn.textContent = v.trim() ? "Note" : "+ Note";
            noteBtn.classList.toggle("has", !!v.trim());
            drawFooter();
            if (autoPicked) this.render(true);
          });
          ta.addEventListener("change", () => this.render(true));
          noteWrap.append(ta);
          li.append(noteWrap);
        }
        lis.push(li);
      }
      listEl.replaceChildren(...lis);
      drawFooter();
    };

    const setQuick = (ids: string[]) => {
      const t = getTicked();
      for (const c of candidates) t.delete(c.id);
      for (const id of ids) t.add(id);
      drawList();
      this.render(true);
    };
    quickBar.append(
      btn("All", () => setQuick(candidates.map((c) => c.id)), "r-btn quiet"),
      btn("Blockers & majors", () => setQuick(candidates.filter((c) => c.severity === "blocker" || c.severity === "major").map((c) => c.id)), "r-btn quiet"),
      btn("None", () => setQuick([]), "r-btn quiet"),
    );

    introTa.addEventListener("input", () => {
      this.postIntro.set(key, introTa.value);
      drawPreview();
    });
    previewDetails.addEventListener("toggle", drawPreview);

    drawList();
    this.root.append(dialog);
    dialog.showModal();
  }

  /** A yes/cancel strip; yes clears the pending confirm, then acts. */
  private confirmBox(key: string, say: string, yes: string, act: () => void): HTMLElement {
    const c = el("div", "r-confirm");
    c.append(
      el("span", "", say),
      btn(yes, () => {
        this.confirm.delete(key);
        act();
      }, "r-btn primary"),
      btn("Cancel", () => {
        this.confirm.delete(key);
        this.render(true);
      }, "r-btn quiet"),
    );
    return c;
  }

  // ---- suggestions under the input ----

  private async showPicks(): Promise<void> {
    this.pickBox.hidden = false;
    this.drawPicks();
    await this.loadPicks();
  }

  private drawPicks(): void {
    if (this.pickBox.hidden) return;
    const q = this.input.value.trim().toLowerCase();
    const parts: HTMLElement[] = [];
    if (!this.picks) parts.push(el("p", "r-none", "Asking GitHub…"));
    else {
      const match = (p: Pick) => !q || p.input.toLowerCase().includes(q) || p.title.toLowerCase().includes(q);
      const group = (label: string, ps: Pick[]) => {
        const shown = ps.filter(match);
        if (!shown.length) return;
        parts.push(el("h4", "r-pick-sec", label));
        for (const p of shown) {
          const b = el("button", "r-pick");
          b.type = "button";
          const top = el("span", "r-pick-title", p.title || p.input);
          const sub = el("span", "r-pick-sub", `${p.input}${p.updated ? ` · ${ago(p.updated)}` : ""}`);
          b.append(top, sub);
          b.addEventListener("click", () => {
            this.input.value = p.input;
            this.fillGo();
            this.pickBox.hidden = true;
            this.go.focus();
          });
          parts.push(b);
        }
      };
      group("Waiting on your review", this.picks.requested);
      group("Your pull requests", this.picks.mine);
      group("Recent branches", this.picks.branches);
      if (this.picks.problem) parts.push(el("p", "r-none", `GitHub didn't answer: ${this.picks.problem}`));
      if (!parts.length) parts.push(el("p", "r-none", q ? "No match. Review runs whatever you typed." : "Nothing open on GitHub, and no pushed branches nearby."));
    }
    this.pickBox.replaceChildren(...parts);
  }
}
