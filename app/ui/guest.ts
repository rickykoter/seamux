// The page a guest opens from an invite link (plan share-session): give a
// name, wait for the host's Allow, then see the shared terminal live on the
// left, with the workspace's pages on the right (filled by the read-only
// pages increment). The link's token lives in the URL fragment, which the
// browser never sends to a server; it goes in the first WebSocket message.
//
// The terminal is set up as the app's NativeTerm is (font, everforest
// colours, Unicode 11 widths), without the app's chrome. A read-only
// guest's keyboard sends nothing; the server drops their keys as well.
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import "@xterm/xterm/css/xterm.css";
import "./everforest.css";
import "./guest.css";
import { badge, canRejoin, canType, chartsOf, first, HISTORY_FIRST, HISTORY_TAIL, historyRows, hue, initials, isGrid, joinHistory, keyGoesOn, next, outText, paneIn, people, pickChartPane, pickPage, pickTab, tabsOf, tokenOf, type Event, type Person, type Screen, type Page, type PageKind, clock, evidenceAsked, evidenceGroups, markAt, seeks, type EvidenceGroup } from "./guest_model";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const bar = { title: $("title"), people: $("people"), badge: $("badge") };
const card = $<HTMLFormElement>("card");
const cardWrap = $("card-wrap");
const termEl = $("term");

// The token: from the link, then kept for this tab only and taken off the
// address bar, so it is not on screen or in a screenshot.
const KEY = "seamux.share.token";
const fromLink = tokenOf(location.hash);
if (fromLink) {
  sessionStorage.setItem(KEY, fromLink);
  history.replaceState(null, "", location.pathname + location.search);
}
const token = fromLink || sessionStorage.getItem(KEY) || "";

let screen: Screen = first(token);
let ws: WebSocket | null = null;
let everyone: Person[] = [];

// ------------------------------------------------------------ the terminal

/** The terminal's colours from everforest.css, in the mode in force. */
function colours(): ITheme {
  const cs = getComputedStyle(document.documentElement);
  const v = (k: string) => cs.getPropertyValue(`--term-${k}`).trim();
  const names = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const;
  const t: Record<string, string> = {
    background: v("bg"), foreground: v("text"), cursor: v("cursor"), cursorAccent: v("cursor-text"),
    selectionBackground: v("selection"), selectionForeground: v("selection-text"),
  };
  for (let i = 0; i < 16; i++) t[i < 8 ? names[i] : "bright" + names[i - 8][0].toUpperCase() + names[i - 8].slice(1)] = v(String(i));
  return t as ITheme;
}

const term = new Terminal({
  fontFamily: "ui-monospace, Menlo, monospace",
  fontSize: 12,
  lineHeight: 1.25,
  cursorBlink: false,
  scrollback: 1000,
  macOptionIsMeta: true,
  allowProposedApi: true,
  theme: colours(),
});
const fit = new FitAddon();
term.loadAddon(fit);
term.loadAddon(new Unicode11Addon());
term.unicode.activeVersion = "11";
term.open(termEl);
withWebgl(term);

/** Draw `t` with WebGL where it can; on a lost context it falls back to DOM
 *  rows and `lost` runs (the history view sizes itself again then, since
 *  DOM cells are wider). One helper for both terminals, so they draw alike. */
function withWebgl(t: Terminal, lost?: () => void): void {
  try {
    const gl = new WebglAddon();
    gl.onContextLoss(() => {
      gl.dispose();
      lost?.();
    });
    t.loadAddon(gl);
  } catch {
    // DOM rows, then.
  }
}
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => (term.options.theme = colours()));

const enc = new TextEncoder();
const sendKeys = (b: Uint8Array) => {
  if (canType(screen) && ws?.readyState === WebSocket.OPEN) ws.send(b);
};
// A key with the history view open closes it first (a read-only guest's
// key only does that); mouse reports never go: the wheel is the page's.
term.onData((d) => {
  if (isMouseReport(d)) return;
  if (hist.open) {
    closeHistory();
    if (screen.s !== "in" || !keyGoesOn(screen.level)) return;
  }
  sendKeys(enc.encode(d));
});
term.onBinary((d) => {
  if (!hist.open && !isMouseReport(d)) sendKeys(Uint8Array.from(d, (c) => c.charCodeAt(0)));
});

/** An xterm mouse report (SGR or X10): tmux's mouse mode would turn the
 *  wheel into copy mode for the whole pane, every client's screen with it. */
function isMouseReport(d: string): boolean {
  return /^\x1b\[(<\d+;\d+;\d+[mM]|M[\s\S]{3})$/.test(d);
}

// ------------------------------------------------------------ history
// The guest's own scrollback (plan share-guest-scroll). tmux keeps copy
// mode per pane, so a wheel sent to it would move every screen. Instead the
// wheel opens a read-only view over the live terminal, filled with the
// pane's history from the share server, which this guest alone scrolls.
// While it is open the newest rows are fetched every second and joined on
// by their overlap. A key, Back to live, or scrolling down past its bottom
// closes it. Nothing here takes the keyboard from the live terminal.

const histEl = document.createElement("div");
histEl.className = "hist";
histEl.hidden = true;
const backBtn = document.createElement("button");
backBtn.className = "hist-back";
backBtn.type = "button";
backBtn.tabIndex = -1;
backBtn.textContent = "Back to live";
backBtn.title = "Back to the live terminal (or press any key)";
termEl.append(histEl, backBtn);
backBtn.hidden = true;
const histTerm = new Terminal({
  fontFamily: "ui-monospace, Menlo, monospace",
  fontSize: 12,
  lineHeight: 1.25,
  cursorBlink: false,
  cursorInactiveStyle: "none",
  disableStdin: true,
  scrollback: 12000,
  allowProposedApi: true,
  theme: colours(),
});
histTerm.loadAddon(new Unicode11Addon());
histTerm.unicode.activeVersion = "11";
histTerm.open(histEl);
// Drawn the way the live terminal is, so a cell is as wide in both and the
// rows line up; the DOM renderer's cells come out a little wider, and the
// same columns then ran past the pane's edge. Without WebGL, histSize still
// keeps them inside the box.
withWebgl(histTerm, () => {
  if (hist.open) histSize(term.cols, term.rows);
});
/** The live terminal's size, but never more columns than the view's own
 *  box holds. */
function histSize(cols: number, rows: number, again = true): void {
  // The cell as xterm measured it (what FitAddon reads too; FitAddon would
  // also take 15px for a scrollbar this view doesn't show).
  // If a later xterm moves that field, the drawn screen's width over its
  // columns gives the same.
  const drawn = histEl.querySelector(".xterm-screen")?.getBoundingClientRect().width ?? 0;
  const cell = (histTerm as unknown as { _core?: { _renderService?: { dimensions?: { css?: { cell?: { width?: number } } } } } })._core?._renderService?.dimensions?.css?.cell?.width || (histTerm.cols > 0 ? drawn / histTerm.cols : 0);
  const fits = cell > 0 ? Math.floor(histEl.clientWidth / cell) : 0;
  histTerm.resize(Math.max(2, fits > 0 ? Math.min(cols, fits) : cols), rows);
  // Not measured yet (it was hidden until now): size it again once drawn.
  if (!fits && again) requestAnimationFrame(() => hist.open && histSize(term.cols, term.rows, false));
}
// Clicks and wheels on the view are the page's: focus stays on the live terminal.
for (const el of [histEl, backBtn]) el.addEventListener("mousedown", (e) => e.preventDefault(), true);
histEl.querySelector("textarea")?.setAttribute("tabindex", "-1");
backBtn.addEventListener("click", () => closeHistory());

/** The view: whether it is open, its rows, whether the first fill came,
 *  the append timer, the request waiting on a reply (its id and kind), and
 *  whether the guest has scrolled up in it. */
const hist = {
  open: false,
  rows: [] as string[],
  filled: false,
  timer: 0,
  asked: null as { id: number; kind: "first" | "tail" } | null,
  nextId: 1,
  wentUp: false,
};

/** Ask for the first fill until it comes, then for the newest rows. Each
 *  request carries an id the server echoes, so a reply from before a close
 *  and reopen is told apart from the one this view waits on. */
function askHistory(): void {
  if (!hist.open || hist.asked || ws?.readyState !== WebSocket.OPEN) return;
  const asked = { id: hist.nextId++, kind: hist.filled ? ("tail" as const) : ("first" as const) };
  hist.asked = asked;
  ws.send(JSON.stringify({ t: "history", id: asked.id, lines: asked.kind === "first" ? HISTORY_FIRST : HISTORY_TAIL }));
  // A reply that never comes (the share ended, a drop) frees the next ask.
  window.setTimeout(() => {
    if (hist.asked === asked) hist.asked = null;
  }, 5000);
}

function openHistory(): void {
  if (hist.open || screen.s !== "in") return;
  hist.open = true;
  hist.filled = false;
  hist.wentUp = false;
  hist.rows = [];
  // Shown before it is sized and cleared: a hidden xterm measures nothing
  // and keeps drawing the rows it showed last time.
  histEl.hidden = backBtn.hidden = false;
  histSize(term.cols, term.rows);
  histTerm.reset();
  histTerm.write("\x1b[2mreading history…\x1b[0m");
  termEl.classList.add("scrolled");
  askHistory();
  hist.timer = window.setInterval(askHistory, 1000);
}

function closeHistory(): void {
  if (!hist.open) return;
  hist.open = false;
  clearInterval(hist.timer);
  hist.asked = null;
  hist.rows = [];
  histEl.hidden = backBtn.hidden = true;
  termEl.classList.remove("scrolled");
}

/** A history reply: the first fill, or rows to join on. One that isn't the
 *  reply this view waits on is dropped; a busy one (asked too soon) is asked
 *  again shortly. */
function tookHistory(msg: { id?: unknown; busy?: unknown; data?: unknown }): void {
  const asked = hist.asked;
  if (!asked || msg.id !== asked.id) return;
  hist.asked = null;
  if (!hist.open) return;
  if (msg.busy === true) {
    window.setTimeout(askHistory, 300);
    return;
  }
  const fresh = historyRows(typeof msg.data === "string" ? msg.data : "");
  if (asked.kind === "first") {
    // An empty fill isn't a fill: the next ask is a whole first fill again,
    // so rows that arrive many at once all come, not only the newest.
    hist.filled = fresh.length > 0;
    hist.rows = fresh;
    histTerm.reset();
    if (!fresh.length) {
      histTerm.write("\x1b[2mno history yet: everything is on screen\x1b[0m");
      return;
    }
    histTerm.write(fresh.join("\r\n"), () => {
      histTerm.scrollToBottom();
      histTerm.refresh(0, histTerm.rows - 1);
    });
    return;
  }
  const add = joinHistory(hist.rows, fresh);
  if (!add.length) return;
  // The first rows after an empty fill replace its "no history yet" line.
  const first = !hist.rows.length;
  if (first) histTerm.reset();
  hist.rows.push(...add);
  // Written below what the guest reads; xterm keeps a scrolled-up view where it is.
  histTerm.write((first ? "" : "\r\n") + add.join("\r\n"));
}

// The wheel: never to tmux. Up on the live terminal opens the view; on the
// view it scrolls the view, and down past its bottom closes it.
term.attachCustomWheelEventHandler((e) => {
  if (e.deltaY < 0) openHistory();
  return false;
});
histTerm.attachCustomWheelEventHandler((e) => {
  const atBottom = () => histTerm.buffer.active.viewportY >= histTerm.buffer.active.baseY;
  if (e.deltaY < 0) {
    hist.wentUp = true;
    return true;
  }
  if (e.deltaY > 0 && atBottom()) {
    closeHistory();
    return false;
  }
  // Scrolling back down to the bottom is back to live: the rows below
  // the history are the live screen. Looked at once xterm has scrolled.
  if (e.deltaY > 0) {
    requestAnimationFrame(() => {
      if (hist.open && hist.wentUp && atBottom()) closeHistory();
    });
  }
  return true;
});
term.onResize(({ cols, rows }) => {
  // The history view keeps the live terminal's size, so its rows line up.
  if (hist.open) histSize(cols, rows);
  if (screen.s === "in" && ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "resize", cols, rows }));
});
let fitTimer = 0;
new ResizeObserver(() => {
  clearTimeout(fitTimer);
  fitTimer = window.setTimeout(() => fit.fit(), 40);
}).observe(termEl);
fit.fit();

// ------------------------------------------------------------ the socket

function connect(name: string): void {
  ws?.close();
  const sock = new WebSocket(`${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`);
  sock.binaryType = "arraybuffer";
  ws = sock;
  sock.onopen = () => {
    fit.fit();
    sock.send(JSON.stringify({ t: "knock", name, token, cols: term.cols, rows: term.rows }));
  };
  sock.onmessage = (m) => {
    if (sock !== ws) return;
    if (m.data instanceof ArrayBuffer) {
      term.write(new Uint8Array(m.data));
      return;
    }
    let msg: { t?: string; guests?: Person[] } & Record<string, unknown>;
    try {
      msg = JSON.parse(String(m.data));
    } catch {
      return;
    }
    if (msg.t === "presence") {
      everyone = msg.guests ?? [];
      drawBar();
      return;
    }
    if (msg.t === "history") {
      tookHistory({ id: msg.id, busy: msg.busy, data: msg.data });
      return;
    }
    if (msg.t === "admitted" && typeof msg.pageKey === "string") pageKey = msg.pageKey;
    if (msg.t === "admitted" || msg.t === "waiting" || msg.t === "denied" || msg.t === "ended") go(msg as unknown as Event);
  };
  sock.onclose = () => {
    if (sock === ws) go({ t: "closed" });
  };
}

function go(e: Event): void {
  const was = screen.s;
  screen = next(screen, e);
  if (screen.s === "in" && was !== "in") watchPages();
  if (screen.s === "out") {
    // Who is here is no longer known once out, and the pages' key is gone.
    everyone = [];
    closeHistory();
    stopPages();
    if (ws) {
      const s = ws;
      ws = null;
      s.close();
    }
  }
  if (screen.s === "in" && was !== "in") {
    term.reset();
    term.focus();
  }
  draw();
}

// ------------------------------------------------------------ the pages
// The workspace's pages (pages.rs, extras.rs), read-only, in tabs by kind:
// Claude's question, plans, reviews, the PR card, and (while the host's
// switch is on) charts, pictures and recordings, evidence, scenarios and
// artifact links. Pictures and evidence show as a grid of thumbnails, a
// click opens one full width; everything else is a page in a sandboxed
// frame that reloads when its file changes. The key came with admitted and
// works only while this guest is in. Nothing here takes the keyboard from
// the terminal.

let pageKey = "";
let pages: Page[] = [];
let tab: PageKind | "" = "";
let shown = "";
// On the Charts tab: the chart shown (shown is then its pane).
let shownChart = "";
let navSig = "";
let shownStamp = "";
let enlarged = "";
let gridSig = "";
let pageTimer = 0;
const pagesEl = $("pages");
const pagesEmpty = $("pages-empty");
const tabBar = document.createElement("div");
tabBar.className = "page-tabs";
tabBar.setAttribute("role", "tablist");
tabBar.setAttribute("aria-label", "Workspace pages");
const pick = document.createElement("select");
pick.className = "page-pick";
pick.setAttribute("aria-label", "Which page");
pick.tabIndex = -1;
const frame = document.createElement("iframe");
frame.className = "page-frame";
// An origin of its own, scripts for its own drawing, nothing else. A
// window it opens may leave the sandbox: a site such as claude.ai, whose
// opener policy refuses a sandboxed window, then loads (instead of
// ERR_BLOCKED_BY_RESPONSE). Each page's own CSP sandbox still decides:
// only the pages the app builds itself, which run no scripts (the PR card,
// the artifact links, the scenarios page; pages.rs card_headers), get it; a
// plan, review or chart page (page_headers) does not.
frame.setAttribute("sandbox", "allow-scripts allow-popups allow-popups-to-escape-sandbox");
frame.setAttribute("referrerpolicy", "no-referrer");
frame.title = "Workspace page";
const pageHead = document.createElement("div");
pageHead.className = "page-head";
const pageState = document.createElement("span");
pageState.className = "page-state";
pageHead.append(pick, pageState);
// A chart's versions and its panes, as two rows of chips; the host's
// pick is marked.
const chartNav = document.createElement("div");
chartNav.className = "chart-nav";
const grid = document.createElement("div");
grid.className = "page-grid";
const big = document.createElement("div");
big.className = "page-big";
pick.onchange = () => {
  if (tab === "chart") {
    shownChart = pick.value;
    shown = "";
  } else {
    shown = pick.value;
  }
  shownStamp = "";
  void pollPages();
};

const pageUrl = (key: string, rest = "") => `/pages/${encodeURIComponent(pageKey)}/${key}${rest}`;
const urlOf = (p: Page) => pageUrl(`${p.kind}/${p.id}`, `?v=${encodeURIComponent(p.stamp)}`);

/** A control that never takes the keyboard from the terminal. */
function noFocus<T extends HTMLElement>(e: T): T {
  e.tabIndex = -1;
  e.addEventListener("mousedown", (ev) => ev.preventDefault());
  return e;
}

async function pollPages(): Promise<void> {
  clearTimeout(pageTimer);
  if (!pageKey) return;
  try {
    const r = await fetch(pageUrl("list"), { cache: "no-store" });
    if (r.ok) pages = await r.json();
  } catch {
    // The socket will say if the share ended.
  }
  if (!pageKey) return;
  drawPages();
  pageTimer = window.setTimeout(() => void pollPages(), document.hidden ? 10000 : 2500);
}

function drawPages(): void {
  const tabs = tabsOf(pages);
  const was = tab;
  tab = pickTab(tabs, tab);
  if (tab !== was) {
    shown = "";
    shownChart = "";
    shownStamp = "";
    enlarged = "";
    gridSig = "";
  }
  const t = tabs.find((x) => x.kind === tab);
  pagesEmpty.hidden = !!t;
  tabBar.hidden = !t;
  if (!tabBar.isConnected) pagesEl.append(tabBar, pageHead, chartNav, frame, grid, big);
  tabBar.replaceChildren(
    ...tabs.map((x) => {
      const b = noFocus(el("button", `page-tab${x.kind === tab ? " on" : ""}`, x.count > 1 ? `${x.label} ${x.count}` : x.label));
      b.type = "button";
      b.setAttribute("role", "tab");
      b.setAttribute("aria-selected", String(x.kind === tab));
      b.onclick = () => {
        tab = x.kind;
        shown = "";
        shownChart = "";
        shownStamp = "";
        enlarged = "";
        gridSig = "";
        drawPages();
      };
      return b;
    }),
  );
  chartNav.hidden = !t || t.kind !== "chart";
  if (!t) {
    pageHead.hidden = frame.hidden = grid.hidden = big.hidden = true;
    frame.removeAttribute("src");
    return;
  }
  if (isGrid(t.kind)) {
    pageHead.hidden = frame.hidden = true;
    frame.removeAttribute("src");
    drawGrid(t.pages);
    return;
  }
  grid.hidden = big.hidden = true;
  if (t.kind === "chart") {
    drawChart(t.pages);
    return;
  }
  shown = pickPage(t, shown);
  const cur = t.pages.find((p) => p.id === shown)!;
  pageHead.hidden = frame.hidden = false;
  pick.hidden = t.pages.length < 2;
  pick.replaceChildren(
    ...t.pages.map((p) => {
      const o = document.createElement("option");
      o.value = p.id;
      o.textContent = p.label;
      return o;
    }),
  );
  pick.value = shown;
  pageState.textContent = t.pages.length < 2 ? [cur.label, cur.state].filter(Boolean).join(" · ") : cur.state;
  // Reload only when the file changed: a reload loses the guest's scroll.
  if (cur.stamp !== shownStamp) {
    shownStamp = cur.stamp;
    frame.src = urlOf(cur);
  }
}

/** The Charts tab: which chart (the dropdown), its versions and its
 *  panes (two rows of chips), and the pane in the frame. */
function drawChart(items: Page[]): void {
  const charts = chartsOf(items);
  const at = pickChartPane(charts, shown, shownChart);
  // A pane gone from the list: whatever shows next loads afresh.
  if (at.pane !== shown) shownStamp = "";
  shown = at.pane;
  shownChart = at.chart;
  const c = charts.find((x) => x.chart === at.chart)!;
  const cur = items.find((p) => p.id === shown)!;
  pageHead.hidden = frame.hidden = false;
  pick.hidden = charts.length < 2;
  pick.replaceChildren(
    ...charts.map((x) => {
      const o = document.createElement("option");
      o.value = x.chart;
      o.textContent = x.label;
      return o;
    }),
  );
  pick.value = c.chart;
  pageState.textContent = charts.length < 2 ? c.label : "";
  // Rebuilt only when what it shows changes, so a click isn't lost to a
  // refresh.
  const sig = [shown, ...c.versions.map((v) => `${v.n}:${v.panes.map((p) => `${p.id}${p.picked ? "*" : ""}`).join("+")}`)].join("|");
  if (sig !== navSig) {
    navSig = sig;
    const latest = c.versions[c.versions.length - 1]?.n;
    const chip = (text: string, on: boolean, go: () => void, cls = "") => {
      const b = noFocus(el("button", `chart-chip${on ? " on" : ""}${cls}`, text));
      b.type = "button";
      b.setAttribute("aria-pressed", String(on));
      b.onclick = () => {
        go();
        shownStamp = "";
        drawPages();
      };
      return b;
    };
    const versions = el("div", "chart-row");
    versions.setAttribute("aria-label", "Versions");
    for (const v of c.versions) {
      const b = chip(`v${v.n}`, v.n === cur.version, () => (shown = paneIn(c, v.n, shown)));
      if (v.n === latest) b.title = "The latest version";
      versions.append(b);
    }
    if (latest !== undefined) versions.append(el("span", "chart-latest", `latest v${latest}`));
    const panes = el("div", "chart-row");
    panes.setAttribute("aria-label", "Panes");
    for (const p of c.versions.find((v) => v.n === cur.version)?.panes ?? []) {
      const b = chip(p.pane || p.label, p.id === shown, () => (shown = p.id), p.picked ? " picked" : "");
      if (p.picked) {
        b.title = "The host picked this one";
        b.append(el("span", "chart-pick", "picked"));
      }
      panes.append(b);
    }
    chartNav.replaceChildren(versions, panes);
  }
  // Reload only when the file changed: a reload loses the guest's scroll.
  if (cur.stamp !== shownStamp) {
    shownStamp = cur.stamp;
    frame.src = urlOf(cur);
  }
}

/** The grid of thumbnails, or one picture or recording full width. */
function drawGrid(items: Page[]): void {
  const one = items.find((p) => p.id === enlarged);
  if (!one) enlarged = "";
  grid.hidden = !!one;
  big.hidden = !one;
  if (one) {
    if (big.dataset.id === one.id + one.stamp) return;
    big.dataset.id = one.id + one.stamp;
    const back = noFocus(el("button", "page-back", "← All"));
    back.type = "button";
    back.onclick = () => {
      enlarged = "";
      big.dataset.id = "";
      drawPages();
    };
    const media = one.state === "video" ? Object.assign(el("video"), { controls: true, autoplay: true, muted: true, playsInline: true }) : el("img");
    media.className = "page-big-media";
    (media as HTMLImageElement | HTMLVideoElement).src = urlOf(one);
    if (media instanceof HTMLImageElement) media.alt = one.label;
    noFocus(media);
    big.replaceChildren(el("div", "page-big-head"), media);
    big.firstElementChild!.append(back, el("span", "page-big-label", one.label));
    return;
  }
  big.dataset.id = "";
  // Rebuilt only when the items change, so thumbnails don't flicker.
  const sig = items.map((p) => p.id + p.stamp).join("|");
  if (sig === gridSig) return;
  gridSig = sig;
  const cellOf = (p: Page) => {
    const cell = noFocus(el("button", "page-cell"));
    cell.type = "button";
    cell.title = p.label;
    const thumb = p.state === "video" ? Object.assign(el("video"), { muted: true, preload: "none", playsInline: true }) : Object.assign(el("img"), { loading: "lazy", alt: p.label });
    thumb.className = "page-thumb";
    (thumb as HTMLImageElement | HTMLVideoElement).src = urlOf(p);
    cell.append(thumb, el("span", "page-cell-label", p.label));
    if (p.state === "video") {
      const play = el("span", "page-cell-play");
      play.innerHTML = '<svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true"><path d="M3 2l5 3-5 3z" fill="currentColor"/></svg>';
      cell.append(play);
    }
    cell.onclick = () => {
      enlarged = p.id;
      drawPages();
    };
    return cell;
  };
  // The judge's evidence comes grouped by scenario: each group full width,
  // its video on top and its stills under it (plan judge-video).
  const { loose, groups } = tab === "evidence" ? evidenceGroups(items) : { loose: items, groups: [] as EvidenceGroup[] };
  grid.replaceChildren(...loose.map(cellOf), ...groups.map(drawGroup));
}

/** One scenario's evidence: its video with a mark at each still's moment,
 *  then the stills with their times. A click on a timed still seeks the
 *  video there and pauses it; an untimed one opens full width. Nothing
 *  here takes the keyboard from the terminal. */
function drawGroup(g: EvidenceGroup): HTMLElement {
  const box = el("section", "ev-group");
  box.dataset.group = g.group;
  box.append(el("h3", "ev-group-head", g.label));
  let video: HTMLVideoElement | null = null;
  if (g.video) {
    const wrap = el("div", "ev-video");
    video = noFocus(Object.assign(el("video"), { controls: true, muted: true, playsInline: true, preload: "metadata" }));
    video.src = urlOf(g.video);
    const line = el("div", "ev-marks");
    line.setAttribute("aria-hidden", "true");
    const v = video;
    const place = () => {
      line.replaceChildren(
        ...g.stills.filter((p) => seeks(g, p)).flatMap((p) => {
          // A Playwright webm may report no duration until played through;
          // how far it can be seeked says the same then.
          const end = Number.isFinite(v.duration) ? v.duration : v.seekable.length ? v.seekable.end(v.seekable.length - 1) : NaN;
          const at = markAt(p.at!, end);
          if (at === null) return [];
          const m = el("span", "ev-mark");
          m.style.left = `${at}%`;
          return [m];
        }),
      );
    };
    v.addEventListener("loadedmetadata", place);
    v.addEventListener("durationchange", place);
    v.addEventListener("progress", place);
    wrap.append(v, line);
    box.append(wrap);
  }
  const strip = el("ol", "ev-stills");
  strip.append(
    ...g.stills.map((p, i) => {
      const li = el("li");
      const b = noFocus(el("button", "ev-still"));
      b.type = "button";
      b.title = p.label;
      const img = Object.assign(el("img"), { loading: "lazy", alt: p.label });
      img.src = urlOf(p);
      b.append(img, el("span", "ev-step", String(i + 1)));
      const timed = seeks(g, p);
      b.onclick = () => {
        if (timed && video) {
          video.currentTime = p.at!;
          video.pause();
          return;
        }
        enlarged = p.id;
        drawPages();
      };
      li.append(b, el("span", "ev-time", timed ? clock(p.at!) : ""));
      return li;
    }),
  );
  if (g.stills.length) box.append(strip);
  return box;
}

// An evidence link on a framed page (it posts { evidence: "<slug>/<id>" }):
// open the Evidence tab at that group. Only the guest's own frame is heard.
window.addEventListener("message", (e) => {
  const listed = [...new Set(pages.filter((p) => p.kind === "evidence" && p.group).map((p) => p.group!))];
  const g = evidenceAsked(e.data, e.source === frame.contentWindow, listed);
  if (!g) return;
  tab = "evidence";
  shown = "";
  shownStamp = "";
  enlarged = "";
  gridSig = "";
  drawPages();
  grid.querySelector<HTMLElement>(`[data-group="${CSS.escape(g)}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" });
});

function watchPages(): void {
  tab = "";
  shown = "";
  shownStamp = "";
  enlarged = "";
  gridSig = "";
  void pollPages();
}

function stopPages(): void {
  pageKey = "";
  pages = [];
  clearTimeout(pageTimer);
  drawPages();
}

// ------------------------------------------------------------ drawing

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function drawBar(): void {
  const me = screen.s === "in" ? screen.id : -1;
  bar.title.textContent = screen.s === "in" && screen.title ? screen.title : "seamux";
  document.title = screen.s === "in" && screen.title ? `${screen.title} · seamux` : "seamux · shared pane";
  bar.people.replaceChildren(
    ...people(everyone, me).map((p) => {
      const d = el("span", `who${p.typing ? " typing" : ""}${p.id === me ? " me" : ""}`, initials(p.name));
      d.style.setProperty("--who", hue(p.id));
      d.title = `${p.name}${p.id === me ? " (you)" : ""} · ${p.level === "read-write" ? "can type" : "watching"}${p.typing ? " · typing" : ""}`;
      return d;
    }),
  );
  if (screen.s === "in") {
    const b = badge(screen.level);
    bar.badge.hidden = false;
    bar.badge.textContent = b.text;
    bar.badge.title = b.title;
    bar.badge.dataset.level = screen.level;
  } else bar.badge.hidden = true;
}

/** The card over the terminal, for every screen but "in". */
function drawCard(): void {
  document.body.dataset.screen = screen.s;
  cardWrap.hidden = screen.s === "in";
  card.replaceChildren();
  card.onsubmit = (e) => e.preventDefault();
  const h = (t: string) => card.append(el("h1", "", t));
  const p = (t: string, cls = "") => card.append(el("p", cls, t));
  switch (screen.s) {
    case "nolink":
      h("Open your invite link");
      p("This page needs the link the host sent you. Open that link instead.");
      break;
    case "name": {
      h("Join a shared pane");
      p("The host will see your name and decide whether to let you in.");
      const input = el("input");
      input.name = "name";
      input.autocomplete = "name";
      input.placeholder = "Your name";
      input.maxLength = 40;
      input.required = true;
      input.value = localStorage.getItem("seamux.share.name") ?? "";
      const join = el("button", "primary", "Ask to join");
      join.type = "submit";
      card.append(input, join);
      card.onsubmit = (e) => {
        e.preventDefault();
        const name = input.value.trim();
        if (!name) return input.focus();
        localStorage.setItem("seamux.share.name", name);
        go({ t: "join" });
        connect(name);
      };
      queueMicrotask(() => input.focus());
      break;
    }
    case "knocking":
      h("Connecting…");
      break;
    case "waiting":
      h("Waiting for the host");
      p("They've been asked to let you in. Keep this page open.");
      card.append(el("div", "dots"));
      break;
    case "out": {
      const t = outText(screen.why);
      h(t.title);
      p(t.line);
      if (canRejoin(screen.why) && token) {
        const again = el("button", "primary", "Rejoin");
        again.type = "button";
        again.onclick = () => {
          screen = first(token);
          draw();
        };
        card.append(again);
      }
      break;
    }
    case "in":
      break;
  }
}

function draw(): void {
  drawBar();
  drawCard();
}

draw();
