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
import { altArrow } from "./altarrow";
import "./everforest.css";
import "./guest.css";
import { setTransport } from "./chat_transport";
import { GuestChatTransport } from "./guest_chat_transport";
import { canPrompt, chatWatchText, isChat, composerKey, hasTurn, tooLongText, turnLostText, hhmm, myChips, refusedText, stateText, turnButton, turnNeededText, turnRefusedText, withPrompts, type Holder, type Prompt } from "./guest_model";
import { badge, canRejoin, canType, chartsOf, first, HISTORY_FIRST, HISTORY_TAIL, historyRows, hue, initials, isGrid, joinHistory, keyGoesOn, next, outText, paneIn, people, pickChartPane, pickPage, pickTab, tabsOf, tokenOf, type Event, type Person, type Screen, type Page, type PageKind, clock, evidenceAsked, evidenceGroups, markAt, seeks, type EvidenceGroup } from "./guest_model";
import { glide } from "./motion";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const bar = { title: $("title"), people: $("people"), badge: $("badge"), turn: $<HTMLButtonElement>("turn"), turnNote: $("turn-note") };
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
// Guests' prompts, as the server last sent them (plan multiplayer-prompts).
let prompts: Prompt[] = [];
/** Who holds the turn for raw keys (plan multiplayer-prompts). */
let holder: Holder = null;
let turnNoteTimer = 0;

// ------------------------------------------------------------ the terminal

/** `fg` blended over `bg` at `alpha`, as #rrggbb; `fg` unchanged when
 *  either isn't a #rrggbb or #rgb colour. The built CSS has short ones:
 *  Vite's minifier writes #ffffff as #fff. */
function faded(fg: string, bg: string, alpha: number): string {
  const long = (c: string) => (/^#[0-9a-f]{3}$/i.test(c) ? "#" + [...c.slice(1)].map((x) => x + x).join("") : c);
  const rgb = (c: string) => (/^#[0-9a-f]{6}$/i.test(long(c)) ? [1, 3, 5].map((i) => parseInt(long(c).slice(i, i + 2), 16)) : null);
  const f = rgb(fg);
  const b = rgb(bg);
  if (!f || !b) return fg;
  return "#" + f.map((x, i) => Math.round(x * alpha + b[i] * (1 - alpha)).toString(16).padStart(2, "0")).join("");
}

/** The terminal's colours from everforest.css, in the mode in force.
 *  `dimCursor`: a guest without the keys gets a faded cursor (its colour
 *  at 35% over the background), since what they type won't land. The
 *  terminal draws with WebGL, so this goes through the theme: CSS on the
 *  cursor's elements matches nothing there. */
function colours(dimCursor = false): ITheme {
  const cs = getComputedStyle(document.documentElement);
  const v = (k: string) => cs.getPropertyValue(`--term-${k}`).trim();
  const names = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const;
  const t: Record<string, string> = {
    background: v("bg"), foreground: v("text"), cursor: v("cursor"), cursorAccent: v("cursor-text"),
    selectionBackground: v("selection"), selectionForeground: v("selection-text"),
  };
  for (let i = 0; i < 16; i++) t[i < 8 ? names[i] : "bright" + names[i - 8][0].toUpperCase() + names[i - 8].slice(1)] = v(String(i));
  if (dimCursor) t.cursor = faded(v("cursor"), v("bg"), 0.35);
  return t as ITheme;
}

/** Whether the main terminal's cursor is drawn dim (no turn for raw keys). */
let cursorDimmed = false;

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
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => (term.options.theme = colours(cursorDimmed)));

const enc = new TextEncoder();
const sendKeys = (b: Uint8Array<ArrayBuffer>) => {
  if (!canType(screen) || ws?.readyState !== WebSocket.OPEN) return;
  // Raw keys only with the turn: without it, say who has the keys.
  if (!hasTurn(screen, holder)) {
    turnNote(turnNeededText(holder));
    return;
  }
  ws.send(b);
};

/** A line beside the turn button for a few seconds. */
function turnNote(text: string): void {
  bar.turnNote.textContent = text;
  clearTimeout(turnNoteTimer);
  turnNoteTimer = window.setTimeout(() => (bar.turnNote.textContent = ""), 4000);
}

bar.turn.onclick = () => {
  const b = turnButton(screen, holder);
  if (b.disabled || ws?.readyState !== WebSocket.OPEN) return;
  ws.send(JSON.stringify(b.take ? { t: "turn", take: true } : { t: "turn", release: true }));
  if (b.take) term.focus();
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
term.attachCustomKeyEventHandler((e) => {
  const word = e.type === "keydown" && altArrow(e);
  if (!word) return true;
  e.preventDefault();
  term.input(word);
  return false;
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
  // also take 14px for a scrollbar this view doesn't show).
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
// Both are taken on the way down: xterm's scroller keeps a wheel it scrolls
// by from xterm's own wheel handler (the live terminal has rows to scroll
// when the host's tmux keeps clients off the alternate screen).
termEl.addEventListener("wheel", (e) => {
  if (histEl.contains(e.target as Node)) return;
  if (e.deltaY < 0) openHistory();
  e.stopPropagation();
}, true);
const histWheel = (e: WheelEvent): boolean => {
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
};
histEl.addEventListener("wheel", (e) => histWheel(e) || e.stopPropagation(), true);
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
    if (chatT?.take(msg)) return;
    if (msg.t === "presence") {
      everyone = msg.guests ?? [];
      drawBar();
      return;
    }
    if (msg.t === "turn" || msg.t === "turn-needed") {
      const had = hasTurn(screen, holder);
      holder = (msg.holder as Holder) ?? null;
      const lost = had && !hasTurn(screen, holder) ? turnLostText(String(msg.why ?? "")) : "";
      if (lost) turnNote(lost);
      if (msg.t === "turn-needed") turnNote(turnNeededText(holder));
      drawBar();
      return;
    }
    if (msg.t === "turn-refused") {
      if (msg.holder) holder = msg.holder as Holder;
      turnNote(turnRefusedText(String(msg.why ?? ""), holder));
      drawBar();
      return;
    }
    if (msg.t === "prompts") {
      prompts = Array.isArray(msg.items) ? (msg.items as Prompt[]) : [];
      // Prompt times are the host's clock: keep how far ours is off.
      if (typeof msg.now === "number") skew = msg.now - Date.now();
      drawComposer();
      drawPages();
      return;
    }
    if (msg.t === "prompt-ok" || msg.t === "prompt-refused") {
      tookAnswer(msg.t === "prompt-ok", Number(msg.ref), String(msg.why ?? ""));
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
    prompts = [];
    closeHistory();
    stopPages();
    if (ws) {
      const s = ws;
      ws = null;
      s.close();
    }
  }
  if (screen.s === "out") unmountChat();
  if (screen.s === "in" && was !== "in") {
    if (isChat(screen)) void mountChat();
    else {
      term.reset();
      term.focus();
    }
  }
  draw();
}

// ------------------------------------------------------------ a shared chat
// A chat pane's share (plan chat-share): the app's own chat view, in the
// terminal's place, over the share's socket (guest_chat_transport.ts). Its
// modules load only now, after the transport is set, so a terminal share's
// guests never load them.

let chatT: GuestChatTransport | null = null;
let chatView: { el: HTMLElement; stop(): void; focus(): void } | null = null;
const chatSlot = el("section", "guest-chat");
chatSlot.setAttribute("aria-label", "Shared chat");
const watchLine = el("p", "guest-chat-watch");

async function mountChat(): Promise<void> {
  if (chatT) return;
  const t = new GuestChatTransport((msg) => {
    if (ws?.readyState !== WebSocket.OPEN) return false;
    ws.send(JSON.stringify(msg));
    return true;
  }, () => pageKey);
  chatT = t;
  setTransport(t);
  termEl.hidden = true;
  chatSlot.replaceChildren(watchLine);
  termEl.after(chatSlot);
  let mods: [typeof import("./chat"), typeof import("./chat_cards")];
  try {
    mods = await Promise.all([import("./chat"), import("./chat_cards")]);
  } catch {
    if (chatT !== t) return;
    // Nothing to retry into: say so where the chat would be.
    chatSlot.append(el("p", "guest-chat-failed", "The chat could not load. Reload the page to try again."));
    return;
  }
  if (chatT !== t) return;
  const [{ ChatView }, { ChatCards }] = mods;
  const v = new ChatView();
  v.onNote = (m) => turnNote(m);
  v.onTerminal = () => turnNote("Only the host can run that in a terminal.");
  v.onShell = () => turnNote("Only the host can use this chat's shell.");
  // The workflow cards, as the app draws them (chat_rail.ts): pages open
  // in the column beside the chat, web pages in a tab of their own.
  const cards = new ChatCards({
    draft: (text) => v.draft(text),
    openPage: () => turnNote("Open it from the pages beside the chat."),
    openWeb: (url) => void window.open(url, "_blank", "noopener,noreferrer"),
    cwd: () => "",
    items: () => v.items(),
    whole: () => v.whole(),
    jumped: () => v.jumped(),
  });
  v.decorate = (it, node) => cards.decorate(it, node);
  v.hasOutCard = (it) => cards.hasCard(it);
  v.outCard = (it) => cards.card(it);
  v.outCardVisible = (it) => cards.cardVisible(it);
  v.chartCard = (id, key) => cards.chartFor(id, key);
  chatView = v;
  chatSlot.append(v.el);
  v.show("shared", "");
  drawChatLevel();
  v.focus();
}

function unmountChat(): void {
  chatT?.closed();
  chatView?.stop();
  chatT = null;
  chatView = null;
}

/** A watcher's line over the chat, and the chat's controls off for them:
 *  the server refuses what they send anyway (share/chat.rs). */
function drawChatLevel(): void {
  const text = chatWatchText(screen);
  watchLine.textContent = text;
  watchLine.hidden = !text;
  chatSlot.classList.toggle("guest-ro", text !== "");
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
  const tabs = withPrompts(tabsOf(pages), prompts.length);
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
  if (!tabBar.isConnected) pagesEl.append(tabBar, pageHead, chartNav, frame, grid, big, logEl);
  logEl.hidden = !t || t.kind !== "prompts";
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
  if (t.kind === "prompts") {
    pageHead.hidden = frame.hidden = grid.hidden = big.hidden = true;
    frame.removeAttribute("src");
    drawLog();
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
  grid.querySelector<HTMLElement>(`[data-group="${CSS.escape(g)}"]`)?.scrollIntoView({ block: "start", behavior: glide() });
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
  const t = turnButton(screen, holder);
  bar.turn.hidden = !t.show;
  bar.turn.textContent = t.text;
  bar.turn.title = t.title;
  bar.turn.disabled = t.disabled;
  bar.turn.toggleAttribute("data-mine", hasTurn(screen, holder));
  const dim = screen.s === "in" && !hasTurn(screen, holder);
  termEl.classList.toggle("no-turn", dim);
  termEl.dataset.cursor = dim ? "dim" : "full";
  if (dim !== cursorDimmed) {
    cursorDimmed = dim;
    term.options.theme = colours(dim);
  }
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
  drawComposer();
}

// ------------------------------------------------------------ prompts
// The composer under the terminal: a read-write guest writes a whole
// prompt and sends it; the share server queues it and delivers it to the
// pane with their name on it. Their own prompts show as chips above the
// box, each waiting one with a drop button. The box takes the keyboard only
// when clicked; Escape gives it back to the terminal.

const composer = $<HTMLFormElement>("composer");
const chipsEl = $("chips");
const promptBox = $<HTMLTextAreaElement>("prompt");
const sendBtn = $<HTMLButtonElement>("send");
const noteEl = $("compose-note");
const logEl = document.createElement("div");
logEl.className = "p-log";
logEl.hidden = true;
logEl.setAttribute("role", "log");
logEl.setAttribute("aria-label", "Prompts sent to Claude");
// The ref of the prompt waiting for the server's answer, and its timer.
let asked = 0;
let askedRef = 0;
let askedTimer = 0;
let chipTimer = 0;
// A prompt whose answer came too late: its ref and the text it carried. A
// late prompt-ok still empties the box, if it holds that text, so a retry
// doesn't send it twice.
let late = { ref: 0, text: "" };
/** The host's clock less this browser's, from the last prompts message. */
let skew = 0;

function grow(): void {
  promptBox.style.height = "auto";
  promptBox.style.height = `${Math.min(promptBox.scrollHeight + 2, 132)}px`;
}
promptBox.addEventListener("input", () => {
  grow();
  // Over the limit: say so as it happens, rather than cutting the text.
  const long = tooLongText(promptBox.value);
  if (long || noteEl.dataset.long) noteEl.textContent = long;
  if (long) noteEl.dataset.long = "1";
  else delete noteEl.dataset.long;
});
promptBox.addEventListener("keydown", (e) => {
  const what = composerKey(e.key, e.shiftKey, e.isComposing);
  if (what === "send") {
    e.preventDefault();
    composer.requestSubmit();
  } else if (what === "terminal") {
    e.preventDefault();
    term.focus();
  }
});
composer.addEventListener("submit", (e) => {
  e.preventDefault();
  if (askedRef || !canPrompt(screen) || ws?.readyState !== WebSocket.OPEN) return;
  const text = promptBox.value;
  if (!text.trim()) {
    noteEl.textContent = refusedText("empty");
    return;
  }
  const long = tooLongText(text);
  if (long) {
    noteEl.textContent = long;
    return;
  }
  askedRef = ++asked;
  late = { ref: askedRef, text };
  sendBtn.disabled = true;
  noteEl.textContent = "";
  ws.send(JSON.stringify({ t: "prompt", text, ref: askedRef }));
  // A share that never answers frees the box again.
  askedTimer = window.setTimeout(() => tookAnswer(false, askedRef, "no answer"), 8000);
});

/** The server's answer to a prompt or a drop. A sent prompt's text leaves
 *  the box only once the server has taken it. */
function tookAnswer(ok: boolean, ref: number, why: string): void {
  if (!ref || ref !== askedRef) {
    if (ok && ref && ref === late.ref && promptBox.value === late.text) {
      promptBox.value = "";
      grow();
      noteEl.textContent = "That prompt went after all.";
    } else if (!ok && why !== "no answer") noteEl.textContent = refusedText(why);
    return;
  }
  clearTimeout(askedTimer);
  askedRef = 0;
  sendBtn.disabled = false;
  if (ok) {
    promptBox.value = "";
    grow();
    noteEl.textContent = "";
  } else {
    noteEl.textContent = why === "no answer" ? "The share didn't answer. Try again." : refusedText(why);
  }
}

function dropMine(id: number): void {
  if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ t: "drop", id }));
}

const X_ICON = '<svg viewBox="0 0 10 10" aria-hidden="true"><path d="M2 2l6 6M8 2l-6 6"/></svg>';

function drawComposer(): void {
  const on = canPrompt(screen);
  composer.hidden = !on;
  if (!on) {
    chipsEl.replaceChildren();
    return;
  }
  const me = screen.s === "in" ? screen.id : -1;
  const now = Date.now() + skew;
  const mine = myChips(prompts, me, now);
  chipsEl.replaceChildren(
    ...mine.map((p) => {
      const c = el("span", "p-chip");
      c.dataset.state = p.state;
      c.title = `${p.text}\n${stateText(p, me)}`;
      c.append(el("span", "p-state", stateText(p, me)), el("span", "p-text", p.text.split("\n")[0]));
      if (p.state === "queued" || p.state === "held") {
        const x = noFocus(el("button", "p-x"));
        x.type = "button";
        x.title = "Drop this prompt";
        x.setAttribute("aria-label", "Drop this prompt");
        x.innerHTML = X_ICON;
        x.onclick = () => dropMine(p.id);
        c.append(x);
      }
      return c;
    }),
  );
  // A finished chip goes once its moment has passed.
  clearTimeout(chipTimer);
  if (mine.some((p) => p.state !== "queued" && p.state !== "held")) chipTimer = window.setTimeout(drawComposer, 1000);
}

/** The Prompts tab: every prompt, oldest first, with who sent it, when,
 *  and what became of it. Kept scrolled to the newest unless the guest
 *  has scrolled up. */
function drawLog(): void {
  const me = screen.s === "in" ? screen.id : -1;
  const atEnd = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight < 24;
  logEl.replaceChildren(
    ...prompts.map((p) => {
      const row = el("div", "p-row");
      row.dataset.state = p.state;
      const who = el("div", "p-who");
      const name = el("span", "p-name", p.guest === me ? `${p.name} (you)` : p.name);
      name.style.setProperty("--who", hue(p.guest));
      who.append(name, el("span", "p-time", hhmm(p.at)), el("span", "p-state", stateText(p, me)));
      row.append(who, el("div", "p-body", p.text));
      return row;
    }),
  );
  if (atEnd) logEl.scrollTop = logEl.scrollHeight;
}

draw();
