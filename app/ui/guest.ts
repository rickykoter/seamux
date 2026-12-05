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
import { badge, canRejoin, canType, first, HISTORY_FIRST, HISTORY_TAIL, historyRows, hue, initials, joinHistory, keyGoesOn, next, outText, people, tokenOf, type Event, type Person, type Screen } from "./guest_model";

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
try {
  const gl = new WebglAddon();
  gl.onContextLoss(() => gl.dispose());
  term.loadAddon(gl);
} catch {
  // DOM rows, then.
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
  histTerm.resize(term.cols, term.rows);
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
  if (hist.open) histTerm.resize(cols, rows);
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
// The workspace's plan and review pages (pages.rs), read-only: a switcher
// over what the host's app lists, and the chosen page in a sandboxed frame
// that reloads when its file changes. The key came with admitted and works
// only while this guest is in.

type Page = { kind: "plan" | "review"; id: string; label: string; state: string; stamp: string };
let pageKey = "";
let pages: Page[] = [];
let shown = "";
let shownStamp = "";
let pageTimer = 0;
const pagesEl = $("pages");
const pagesEmpty = $("pages-empty");
const pick = document.createElement("select");
pick.className = "page-pick";
pick.setAttribute("aria-label", "Which page");
const frame = document.createElement("iframe");
frame.className = "page-frame";
// An origin of its own, scripts for its own drawing, nothing else.
frame.setAttribute("sandbox", "allow-scripts allow-popups");
frame.setAttribute("referrerpolicy", "no-referrer");
frame.title = "Workspace page";
const pageHead = document.createElement("div");
pageHead.className = "page-head";
const pageState = document.createElement("span");
pageState.className = "page-state";
pageHead.append(pick, pageState);
pick.onchange = () => {
  shown = pick.value;
  shownStamp = "";
  void pollPages();
};

const pageUrl = (key: string, rest = "") => `/pages/${encodeURIComponent(pageKey)}/${key}${rest}`;
const keyOf = (p: Page) => `${p.kind}/${p.id}`;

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
  if (!pages.some((p) => keyOf(p) === shown)) {
    shown = pages[0] ? keyOf(pages[0]) : "";
    shownStamp = "";
  }
  drawPages();
  pageTimer = window.setTimeout(() => void pollPages(), document.hidden ? 10000 : 2500);
}

function drawPages(): void {
  const cur = pages.find((p) => keyOf(p) === shown);
  pagesEmpty.hidden = !!cur;
  pageHead.hidden = frame.hidden = !cur;
  if (!cur) {
    frame.removeAttribute("src");
    return;
  }
  if (!pageHead.isConnected) pagesEl.append(pageHead, frame);
  pick.replaceChildren(
    ...pages.map((p) => {
      const o = document.createElement("option");
      o.value = keyOf(p);
      o.textContent = `${p.kind === "plan" ? "Plan" : "Review"}: ${p.label}`;
      return o;
    }),
  );
  pick.value = shown;
  pageState.textContent = cur.state;
  // Reload only when the file changed: a reload loses the guest's scroll.
  if (cur.stamp !== shownStamp) {
    shownStamp = cur.stamp;
    frame.src = pageUrl(shown) + `?v=${encodeURIComponent(cur.stamp)}`;
  }
}

function watchPages(): void {
  shown = "";
  shownStamp = "";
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
