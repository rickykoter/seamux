// The native terminal: a pane with a tmux session, drawn by xterm.js from
// its own tmux client in a PTY (pty_app.rs). tmux owns the session and its
// history; the app is a client of it.
//
// TermSlot puts it where a pane is tmux-backed. Any other pane is "plain":
// the slot draws nothing, and the sheet says why.
import { nearAttend } from "./tiles";
import { say } from "./tuck";
import { Channel, invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { getCurrentWebview } from "@tauri-apps/api/webview";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { ClipboardAddon, type ClipboardSelectionType } from "@xterm/addon-clipboard";
import { SearchAddon } from "@xterm/addon-search";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { WebglAddon } from "@xterm/addon-webgl";
import "@xterm/xterm/css/xterm.css";
import "./pane.css";
import { altArrow } from "./altarrow";
import { findPrompt, type Prompt } from "./bang";
import { BangMenu } from "./bangmenu";
import { BgStrip } from "./bgstrip";
import { StopBanner } from "./stopbanner";
import { HeldBanner, type HeldAct } from "./heldbanner";
import { ShareChip } from "./sharechip";
import { bangLinks, follow, HoverCard, pathLinks, type Hovered } from "./panelinks";
import { screenRows } from "./termrows";
import { PaneCat } from "./panecat";
import { LabPanel, labStore, ScrollStats, type LabStore } from "./scrolllab";
import { onShown } from "./seen";
import { ChatView } from "./chat";
import { chatFlow } from "./chat_rail";

// A page that starts (or reloads) owns no terminal yet: any its last life
// left attached would keep its tmux client, and its size, for nothing.
void invoke("pty_reset").catch(() => {});

/** The terminal font when no config names one (Ghostty's own default is
 *  bundled, so the system's monospace stands in for it). */
const FONT = "ui-monospace, Menlo, monospace";

/** Fits the whole width: the addon keeps 14px for a scrollbar the pane never
 *  draws (pane.css), a blank strip down its right side. It keeps none for a
 *  terminal without scrollback, so it is told this is one. */
class WideFit extends FitAddon {
  override activate(t: Terminal): void {
    super.activate(Object.create(t, { options: { value: { scrollback: 0 } } }) as Terminal);
  }
}

/** The xterm 256-colour cube and grey ramp (slots 16-255), as every
 *  terminal draws them by default. */
function std256(n: number): string {
  const hex = (x: number) => x.toString(16).padStart(2, "0");
  if (n >= 232) {
    const g = 8 + (n - 232) * 10;
    return `#${hex(g)}${hex(g)}${hex(g)}`;
  }
  const i = n - 16;
  const c = (x: number) => (x === 0 ? 0 : 55 + x * 40);
  return `#${hex(c(Math.floor(i / 36)))}${hex(c(Math.floor(i / 6) % 6))}${hex(c(i % 6))}`;
}

/** The terminal's colours, for the mode in force: seamux's own, the
 *  --term-* tokens in theme/everforest.css (synced into everforest.css, so
 *  the page's computed style holds the right mode's). Dark is Ghostty's
 *  Everforest Dark Hard, light seamux's own; theme_sync.py --check holds the
 *  word slots to 4.5:1 on the ground. A Ghostty config's colours are
 *  never used: they named a theme drawn for another ground. Null when the
 *  stylesheet has not loaded.
 *  Any 256-colour slot the palette tints for the mode (--term-16 to
 *  --term-255: diff lines, changed words, raised bands) replaces the
 *  standard one, so a Claude theme that names it (seamux foam) follows the
 *  flip; theme_sync.py's TERM_TINTS says which. */
function colours(): (ITheme & { background: string }) | null {
  const cs = getComputedStyle(document.documentElement);
  const v = (k: string) => cs.getPropertyValue(`--term-${k}`).trim();
  const names = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"] as const;
  const theme: Record<string, string> = {
    background: v("bg"),
    foreground: v("text"),
    cursor: v("cursor"),
    cursorAccent: v("cursor-text"),
    selectionBackground: v("selection"),
    selectionForeground: v("selection-text"),
  };
  for (let i = 0; i < 16; i++) theme[i < 8 ? names[i] : "bright" + names[i - 8][0].toUpperCase() + names[i - 8].slice(1)] = v(String(i));
  if (!Object.values(theme).every(Boolean)) return null;
  const ext = Array.from({ length: 240 }, (_, i) => std256(i + 16));
  for (let n = 16; n < 256; n++) ext[n - 16] = v(String(n)) || ext[n - 16];
  return { ...theme, extendedAnsi: ext } as ITheme & { background: string };
}

/** A workspace's colour as the page shows it in the mode in force (index.html's
 *  --ws), as the plain hex xterm.js can read. */
function lifted(raw: string): string {
  const el = document.createElement("i");
  el.style.setProperty("--ws-raw", raw);
  el.style.color = "var(--ws)";
  document.body.append(el);
  const c = getComputedStyle(el).color;
  el.remove();
  const g = Object.assign(document.createElement("canvas"), { width: 1, height: 1 }).getContext("2d");
  if (!g) return raw;
  g.fillStyle = raw;
  g.fillStyle = c;
  g.fillRect(0, 0, 1, 1);
  return "#" + [...g.getImageData(0, 0, 1, 1).data.slice(0, 3)].map((n) => n.toString(16).padStart(2, "0")).join("");
}

/** The font a Ghostty config names, if any: the one thing seamux
 *  takes from it. Asked once: a font does not change with the appearance. */
type Font = { fontFamily?: string; fontSize?: number };
let font: Promise<Font | null> | null = null;
function configFont(): Promise<Font | null> {
  font ??= invoke<Font>("term_look")
    .then((l) => ({ fontFamily: l?.fontFamily, fontSize: l?.fontSize }))
    .catch(() => null);
  return font;
}

/** Command keys a Mac terminal turns into line editing, as iTerm and
 *  Ghostty do: start and end of line, and delete to its start. */
/** Sent as tmux key names with send-keys, so a tmux prefix bound to C-a
 *  never takes ⌘←. */
const CMD_KEYS: Record<string, string> = { ArrowLeft: "C-a", ArrowRight: "C-e", Backspace: "C-u" };

/** What Enter with Shift or Ctrl sends: the CSI u form (`ESC [ 13 ; m u`),
 *  which tmux (extended-keys on) passes to Claude, so Shift+Enter makes a
 *  newline there instead of sending the prompt. xterm.js alone sends a bare
 *  CR for both. A program that did not ask for modified keys (a shell) gets
 *  tmux's plain Enter. Null for every other key, plain Enter included. */
export function enterSequence(e: { key: string; shiftKey: boolean; ctrlKey: boolean; altKey: boolean; metaKey: boolean }): string | null {
  if (e.key !== "Enter" || e.metaKey || e.altKey || !(e.shiftKey || e.ctrlKey)) return null;
  return `\x1b[13;${1 + (e.shiftKey ? 1 : 0) + (e.ctrlKey ? 4 : 0)}u`;
}

/** A program's copy (OSC 52) reaches the clipboard only this soon after a
 *  click, drag or key in the pane: a copy the person made. Text a program
 *  merely prints (a file, a web response) cannot replace the clipboard. */
const COPY_AFTER_TOUCH_MS = 1500;

/** One wheel report goes out per this many rows of wheel travel: the view
 *  keeps up with the finger, and a trackpad's trickle of tiny events (its
 *  momentum's tail) no longer sends a report each. */
const ROWS_PER_REPORT = 1;

/** Wheel events this page made itself, which xterm.js may turn into reports. */
const paced = new WeakSet<Event>();

/** A mouse report xterm.js sends as text (SGR or X10 form). */
const isMouseReport = (d: string) => d.startsWith("\x1b[<") || d.startsWith("\x1b[M");

/** Every native terminal, for the drop that lands on one of them. */
const live = new Set<NativeTerm>();
let dropping = false;

// The app's appearance flips (appearance.ts sets the window's theme, which
// this media query follows): every terminal takes the new look at once.
matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
  for (const t of live) t.retheme();
});
// Daylight changes the palette without changing the scheme.
new MutationObserver(() => {
  for (const t of live) t.retheme();
}).observe(document.documentElement, { attributes: true, attributeFilter: ["data-daylight"] });

/** Files dropped on the window: Tauri catches the drop and says where. The
 *  pane under it, if any, takes their paths. Listened for once, for all. */
function listenForDrops(): void {
  if (dropping) return;
  dropping = true;
  void getCurrentWebview()
    .onDragDropEvent((ev) => {
      const p = ev.payload;
      const at = "position" in p ? { x: p.position.x / devicePixelRatio, y: p.position.y / devicePixelRatio } : null;
      const under = at ? [...live].find((t) => t.contains(at.x, at.y)) : undefined;
      for (const t of live) t.dropHint((p.type === "enter" || p.type === "over") && t === under);
      if (p.type === "drop" && under) under.drop(p.paths);
    })
    .catch(() => {});
}

/** `s` as one shell word, as a terminal pastes a dropped file. */
const shellWord = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, "'\\''")}'`);

/** The font size a pane was set to (⌘+ / ⌘-), kept per pane. */
const FONT_KEY = (surface: string) => `seamux.paneFont.${surface}`;
function savedFont(surface: string): number | null {
  try {
    const v = Number(localStorage.getItem(FONT_KEY(surface)));
    return v >= 8 && v <= 28 ? v : null;
  } catch {
    return null;
  }
}
function saveFont(surface: string, size: number | null): void {
  try {
    if (size === null) localStorage.removeItem(FONT_KEY(surface));
    else localStorage.setItem(FONT_KEY(surface), String(size));
  } catch {
    /* kept for this session only */
  }
}

/** What a copy says it took. */
function copied(text: string): string {
  const lines = text.replace(/\n$/, "").split("\n").length;
  return lines > 1 ? `Copied ${lines} lines` : `Copied ${text.length.toLocaleString()} characters`;
}

/** How long an unseen terminal stays attached: a tab flick keeps it. */
const DETACH_AFTER = 1500;
/** How long an unseen terminal keeps its GPU drawing: WebKit holds a few
 *  WebGL contexts and each keeps its glyph atlas, so one out of sight for a
 *  few seconds gives it up so WebKit.GPU can idle, and takes a new one back
 *  when shown again. */
const GL_AFTER = 5_000;

/** The Dock's answer to a command bash-guard held in `pane` (a card's run
 *  held, copy held or dismiss held), given once the Dock has brought that
 *  pane forward: its terminal is found as it attaches, then answers as its
 *  banner would, on the record seen at `at`. */
export async function answerHeld(pane: string, what: HeldAct, at: number): Promise<boolean | null> {
  const want = pane.toLowerCase();
  for (let i = 0; i < 30; i++) {
    const t = [...live].find((x) => x.pane.toLowerCase() === want && x.attached);
    if (t) {
      // A pane just shown draws its screen a moment after it attaches, and
      // Run in chat reads Claude's prompt off that screen.
      if (i > 0) await new Promise((r) => setTimeout(r, 300));
      return t.held(what, at);
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  // The pane never showed: null, so the Dock says so (a refusal the pane
  // made has already been said there).
  return null;
}

export class NativeTerm {
  /** The tmux client ended (the session closed, or it never attached). */
  onExit: () => void = () => {};
  el = document.createElement("div");
  private term: Terminal;
  private fit = new WideFit();
  private opened = false;
  private surface = "";
  private id: number | null = null;
  private attaching = false;
  /** The detach (and the GPU's release) waiting while the terminal is unseen. */
  private letGo = 0;
  private dropGl = 0;
  /** The GPU drawing was given up unseen, and comes back when shown. */
  private glDropped = false;
  /** On screen at the last check: coming on screen, the banners read again. */
  private onPage = false;
  /** When Esc last went to the pane, so a second one leaves instead. */
  private escAt = 0;
  /** When the person last clicked, let go or typed in the pane. */
  private touchedAt = 0;
  private fitTimer = 0;
  /** Bumped by every attach and detach: a channel answers only for the
   *  attach that made it, so the exit a detach provokes, or bytes a killed
   *  client left in flight, are never taken for this one's. */
  private gen = 0;
  /** The link under the pointer, if any. */
  private link: Hovered | null = null;
  private card: HoverCard;
  /** "N lines up · back to bottom", while tmux has the pane scrolled back. */
  private pill = document.createElement("button");
  private pillTimer = 0;
  /** A short note over the pane ("Copied 3 lines"). */
  private note = document.createElement("div");
  private noteTimer = 0;
  /** The font size a Ghostty config gives; a pane's own size overrides it. */
  private baseFont = 12;
  /** The wheel went to tmux since the last key: it may be in copy mode. */
  private scrolled = false;
  /** Wheel travel not yet sent, in pixels, and when the wheel last moved. */
  private wheelLeft = 0;
  private wheelAt = 0;
  /** Keys go out one after another: the next waits for the last. */
  private keys: Promise<unknown> = Promise.resolve();
  private search = new SearchAddon();
  /** ⌘F's bar: what this pane has shown since it opened, searched. */
  private find = document.createElement("div");
  private findInput = document.createElement("input");
  private findCount = document.createElement("span");
  /** The Dock's cat, peeking in while Claude waits for you. */
  private cat = new PaneCat();
  /** A `!` command's menu: run it in the chat or the ⌘J shell. */
  private bang: BangMenu;
  /** Where xterm.js draws: the pane less the background-shell strip. */
  private screen = document.createElement("div");
  /** Claude's background shells, under the terminal. */
  private bg: BgStrip;
  /** Over the pane while an API error has its turn stopped. */
  private stopBanner: StopBanner;
  /** Over Claude's prompt while bash-guard holds a command it refused here. */
  private heldBanner: HeldBanner;
  /** Beside Claude's prompt in bash mode: run it in the ⌘J shell instead. */
  private bashChip = document.createElement("button");
  /** Share this pane: the chip, its popover, the join banner, the LIVE ring. */
  private share: ShareChip;
  /** Claude's prompt as last read off the screen (buffer row, 1-based, in
   *  `row`), and when the next read is due. */
  private promptNow: Prompt & { abs?: number } = { kind: "none" };
  private promptTimer = 0;
  /** How this pane draws and scrolls (scrolllab.ts), what its last scroll
   *  cost, and ⌥⌘L's panel of both. */
  private lab: LabStore;
  private stats = new ScrollStats();
  private labPanel: LabPanel;
  /** The GPU renderer, while it draws (none: xterm.js's DOM rows). */
  private webgl: WebglAddon | null = null;
  /** The mode's colours, before the cursor takes Claude's state. */
  private baseTheme: ITheme | null = null;
  private cursorKey = "";
  private wsHex = "";
  /** Wheel reports gathering for one write, until the write before it is done. */
  private mouseLink: string[] | null = null;

  constructor(opts: { lab?: LabStore; labTitle?: string } = {}) {
    this.lab = opts.lab ?? labStore;
    this.labPanel = new LabPanel(this.lab, { title: opts.labTitle, closable: !opts.labTitle });
    this.labPanel.toggle(!!opts.labTitle);
    this.stats.onBurst = (b) => this.labPanel.show(b);
    const open = (uri: string, e?: MouseEvent) => void follow(uri, this.id, e);
    const hovered = (e: MouseEvent, uri: string, y: number, label: string) => {
      this.link = { uri, y, label, go: (ev) => open(uri, ev) };
      this.card.hover(uri, e);
    };
    const left = () => {
      this.link = null;
      this.card.hide();
    };
    this.el.className = "native-term";
    this.card = new HoverCard(this.el);
    this.pill.className = "pane-pill";
    this.pill.type = "button";
    this.pill.hidden = true;
    this.pill.addEventListener("mousedown", (e) => e.stopPropagation(), true);
    this.pill.addEventListener("click", () => this.toBottom());
    this.note.className = "pane-note";
    this.note.setAttribute("role", "status");
    this.note.hidden = true;
    this.bashChip.className = "pane-bashchip";
    this.bashChip.type = "button";
    this.bashChip.hidden = true;
    this.bashChip.title = "Run this command in the ⌘J shell instead of the chat (⇧⌘↩)";
    this.bashChip.textContent = "Run in ⌘J shell ⇧⌘↩";
    this.bashChip.addEventListener("mousedown", (e) => e.stopPropagation(), true);
    this.bashChip.addEventListener("click", () => this.bashToShell());
    this.screen.className = "pane-screen";
    this.bg = new BgStrip((t) => this.say(t));
    // The strip takes its own row: the terminal fits the rest.
    this.bg.onChange = () => {
      this.el.classList.toggle("has-bg", !this.bg.el.hidden);
      if (this.visible()) this.fitSafe();
    };
    this.stopBanner = new StopBanner({ type: (line) => this.typeLine(line), say: (t) => this.say(t) });
    this.heldBanner = new HeldBanner({
      ready: () => this.promptFree(),
      chat: (cmd) => this.runInChat(cmd),
      shell: (cmd) => this.runInShell(cmd),
      copy: (cmd) => void invoke("copy_text", { text: cmd }).then(() => this.say("Copied"), () => this.say("Couldn't copy")),
      say: (t) => this.say(t),
    });
    this.heldBanner.onChange = () => this.placeHeld();
    this.share = new ShareChip(this.el);
    this.el.append(this.screen, this.bg.el, this.bg.list, this.stopBanner.el, this.heldBanner.el, this.pill, this.note, this.cat.el, this.bashChip, ...this.share.parts, this.labPanel.el);
    this.bang = new BangMenu(this.el, {
      chat: (cmd) => this.runInChat(cmd),
      shell: (cmd) => this.runInShell(cmd),
      copy: (cmd) => void invoke("copy_text", { text: cmd }).then(() => this.say("Copied"), () => this.say("Couldn't copy")),
    });
    // Files or an image on the clipboard: the app reads the pasteboard itself
    // (clip_app.rs). Files paste as their paths and an image as the path of a
    // PNG it writes, which Claude takes as an attachment. Leaving the image to
    // Claude's own Ctrl-V gave a Finder copy's icon, or a blank picture.
    // (On the pane, captured, so it runs before xterm.js's own paste.)
    this.el.addEventListener(
      "paste",
      (e) => {
        const d = e.clipboardData;
        if (!d) return;
        const files = d.types.includes("Files") || [...d.items].some((i) => i.kind === "file" || i.type.startsWith("image/"));
        if (!files) return;
        e.preventDefault();
        e.stopPropagation();
        void this.pasteClip();
      },
      true,
    );
    live.add(this);
    listenForDrops();
    this.term = new Terminal({
      fontFamily: FONT,
      fontSize: 12,
      lineHeight: 1.25,
      cursorBlink: false,
      // tmux keeps the history; this is only what scrolled by while attached.
      scrollback: 1000,
      macOptionIsMeta: true,
      // tmux has the mouse: Option-drag selects here, as in other terminals.
      macOptionClickForcesSelection: true,
      // Unicode 11 widths (below) are a proposed API.
      allowProposedApi: true,
      // Links a program marks (OSC 8, as Claude prints them): tmux passes
      // them on (the client says it can), and a click opens them as below.
      linkHandler: {
        activate: (e, uri) => open(uri, e),
        hover: (e, uri, range) => hovered(e, uri, range.start.y, this.textAt(range)),
        leave: left,
      },
    });
    // The cursor never blinks: a blink redraws the terminal all day. A program
    // can ask for one (DECSCUSR, private mode 12), so it is taken back. xterm
    // puts DECSCUSR's blink over the option, so only its shape is taken here.
    const solid = () => {
      queueMicrotask(() => (this.term.options.cursorBlink = false));
      return false;
    };
    this.term.parser.registerCsiHandler({ intermediates: " ", final: "q" }, (ps) => {
      const shape = (["block", "underline", "bar"] as const)[Math.ceil((Number(ps[0]) || 1) / 2) - 1];
      if (shape) this.term.options.cursorStyle = shape;
      return true;
    });
    this.term.parser.registerCsiHandler({ prefix: "?", final: "h" }, (ps) => (ps.includes(12) ? solid() : false));
    this.term.loadAddon(this.fit);
    // Emoji and CJK two cells wide, as tmux counts them, so Claude's boxes
    // and columns line up.
    this.term.loadAddon(new Unicode11Addon());
    this.term.unicode.activeVersion = "11";
    this.term.loadAddon(this.search);
    this.buildFind();
    for (const kind of ["mousedown", "mouseup", "keydown"]) this.el.addEventListener(kind, () => (this.touchedAt = performance.now()), true);
    // A bell while the person is in the pane is heard: it never asks for
    // them on the Wall. (A moment later, so tmux's hook has marked it.)
    this.term.onBell(() => {
      const id = this.id;
      if (id !== null && this.el.classList.contains("focused")) window.setTimeout(() => void invoke("pty_seen", { id }).catch(() => {}), 300);
    });
    // tmux's copy (a drag, let go) comes as OSC 52: onto the clipboard. A
    // program never reads the clipboard back.
    const provider: { readText: () => string; writeText: (sel: ClipboardSelectionType, text: string) => void } = {
      readText: () => "",
      writeText: (_sel: ClipboardSelectionType, text: string) => {
        if (performance.now() - this.touchedAt > COPY_AFTER_TOUCH_MS) return;
        void invoke("copy_text", { text }).then(
          () => this.say(copied(text)),
          () => this.say("Couldn't copy"),
        );
      },
    };
    this.term.loadAddon(new ClipboardAddon(undefined, provider));
    // Links: tmux has the mouse, so xterm.js alone opens one only on a
    // Command-click; a plain click on the link under the pointer opens it too,
    // before tmux sees the click.
    this.term.loadAddon(
      new WebLinksAddon((e, uri) => open(uri, e), {
        hover: (e, uri, range) => hovered(e, uri, range?.start.y ?? 0, uri),
        leave: left,
      }),
    );
    // File paths: those on disk, from the pane's folder, open in VS Code.
    this.term.registerLinkProvider(pathLinks(this.term, () => this.id, (h) => (this.link = h)));
    // `!` commands Claude suggests: a menu to run them, on hover or click.
    this.term.registerLinkProvider(
      bangLinks(
        this.term,
        () => (this.promptNow.kind === "none" ? -1 : (this.promptNow.abs ?? -1)),
        (h, cmd, e) => {
          this.link = h;
          if (h && e) this.bang.hover(cmd, e);
          else this.bang.leave();
        },
        (cmd, e) => this.bang.pin(cmd, e),
      ),
    );
    // Claude's prompt, read again a moment after the screen changes.
    this.term.onRender(() => {
      this.stats.render();
      if (this.promptTimer) return;
      this.promptTimer = window.setTimeout(() => {
        this.promptTimer = 0;
        this.readPrompt();
      }, 150);
    });
    this.el.addEventListener(
      "mousedown",
      (e) => {
        // The pane's overlays take their own clicks (this runs first, on the
        // way down). A click anywhere else closes a `!` command's menu.
        const on = e.target instanceof Node ? e.target : null;
        if (on && [this.bang.el, this.bg.el, this.bg.list, this.stopBanner.el, this.heldBanner.el, this.bashChip, ...this.share.parts].some((x) => x.contains(on))) return;
        if (!this.link) this.bang.hide();
        if (!this.link || e.button !== 0 || e.metaKey || e.altKey) return;
        // The screen may have moved under a still pointer: only a link still
        // on its row opens; otherwise the click is tmux's.
        const row = this.term.buffer.active.getLine(this.link.y - 1)?.translateToString(true) ?? "";
        if (!this.link.label || !row.includes(this.link.label.slice(0, 24))) {
          this.link = null;
          return;
        }
        e.preventDefault();
        e.stopPropagation();
        this.card.hide();
        this.link.go(e);
      },
      true,
    );
    this.term.onData((d) => this.send({ data: d }, !isMouseReport(d)));
    this.term.attachCustomWheelEventHandler((e) => this.wheel(e));
    this.term.onBinary((b) => this.send({ raw: Array.from(b, (c) => c.charCodeAt(0)) }));
    this.term.onResize(({ cols, rows }) => this.id !== null && void invoke("pty_resize", { id: this.id, cols, rows }).catch(() => {}));
    this.term.attachCustomKeyEventHandler((e) => this.key(e));
    new ResizeObserver(() => {
      clearTimeout(this.fitTimer);
      this.fitTimer = window.setTimeout(() => this.visible() && this.fitSafe(), 40);
      this.check();
    }).observe(this.el);
    // Attach while on screen, let go a moment after it is not. Told, not
    // polled: shown or hidden on the page (display none takes the size to
    // nothing and the intersection away), and the window's own visibility.
    new IntersectionObserver(() => this.check()).observe(this.el);
    document.addEventListener("visibilitychange", () => this.check());
    window.addEventListener("seamux:app-activity", () => this.check());
    // The lab's switches take effect at once: a new frames mode needs a
    // client attached with (or without) tmux's sync feature.
    this.lab.on((now, was) => {
      if (now.renderer !== was.renderer) this.applyRenderer();
      if (now.frames !== was.frames && (this.id !== null || this.attaching)) {
        this.detach();
        if (this.opened) this.term.reset();
        this.check();
      }
    });
  }

  /** Draw with the GPU or with DOM rows, as the lab says. A lost GPU
   *  context falls back to DOM rows for this pane. */
  private applyRenderer(): void {
    if (!this.opened) return;
    const want = this.lab.get().renderer === "webgl";
    if (want && !this.webgl) {
      try {
        const gl = new WebglAddon();
        gl.onContextLoss(() => {
          gl.dispose();
          if (this.webgl === gl) this.webgl = null;
          this.paintCursor();
          this.say("GPU drawing stopped: back to DOM rows");
        });
        this.term.loadAddon(gl);
        this.webgl = gl;
      } catch {
        this.webgl = null;
        this.say("No GPU drawing here: DOM rows");
      }
    } else if (!want && this.webgl) {
      this.webgl.dispose();
      this.webgl = null;
    }
    this.paintCursor();
  }

  /** The workspace's own colour, a plain hex, or "" for none. */
  wsColor(hex: string): void {
    this.wsHex = hex;
    this.paintCursor();
  }

  /** The cursor wears the workspace's colour, and amber while Claude waits
   *  for you. A workspace near amber, or near the cursor's own (#e69875, hue
   *  19°), or with no colour, wears the text's: the theme's own cursor is that
   *  amber in dark, and amber here means one thing. With DOM rows pane.css
   *  tints it amber; the GPU draws no DOM cursor, so there the theme does. */
  private paintCursor(): void {
    const base = this.baseTheme;
    if (!base) return;
    const waits = this.el.dataset.agent === "needs_input";
    const amber = waits && !!this.webgl;
    const own = this.wsHex && !nearAttend(this.wsHex) && !nearAttend(this.wsHex, 19) ? this.wsHex : "";
    const key = `${waits}|${amber}|${own}|${base.background}`;
    if (key === this.cursorKey) return;
    this.cursorKey = key;
    const ws = own ? lifted(own) : "";
    // The focus ring wears it too, waiting or not (index.html): amber is the cursor's.
    if (ws) this.el.style.setProperty("--term-ring", ws);
    else this.el.style.removeProperty("--term-ring");
    this.term.options.theme = amber
      ? { ...base, cursor: "#e69875", cursorAccent: "#1e2326" }
      : ws
        ? { ...base, cursor: ws, cursorAccent: base.background }
        : { ...base, cursor: base.foreground, cursorAccent: base.background };
  }

  /** Bytes to the pane, in order. A typed key after a wheel scroll first
   *  takes tmux out of copy mode, so it reaches Claude, not tmux. */
  private send(k: { data?: string; raw?: number[] }, typed = false): void {
    const id = this.id;
    if (id === null) return;
    const report = !typed && k.data !== undefined && isMouseReport(k.data);
    if (report && this.lab.get().wheel === "batch") {
      // Reports that come while the write before is in flight join one
      // write: Claude reads them at once and redraws once, not per report.
      if (this.mouseLink) {
        this.mouseLink.push(k.data!);
        return;
      }
      const link = [k.data!];
      this.mouseLink = link;
      this.keys = this.keys
        .then(() => {
          if (this.mouseLink === link) this.mouseLink = null;
          this.stats.wrote(link.length);
          return invoke("pty_write", { id, data: link.join("") });
        })
        .catch(() => {});
      return;
    }
    // Anything else ends the gathering: later reports go after it.
    this.mouseLink = null;
    if (report) this.stats.wrote(1);
    if (typed && this.scrolled) {
      this.scrolled = false;
      this.keys = this.keys.then(() => invoke("pty_leave_scroll", { id })).catch(() => {});
    }
    this.keys = this.keys.then(() => invoke("pty_write", { id, ...k })).catch(() => {});
  }

  /** Whether the page point (x, y) is on this pane. */
  contains(x: number, y: number): boolean {
    if (!this.visible()) return false;
    const r = this.el.getBoundingClientRect();
    return x >= r.left && x < r.right && y >= r.top && y < r.bottom;
  }

  /** Files are being dragged over this pane (or not). */
  dropHint(on: boolean): void {
    this.el.classList.toggle("drop-on", on);
  }

  /** Files dropped here: their paths, typed in as a paste. */
  drop(paths: string[]): void {
    if (!paths.length || this.id === null) return;
    this.term.paste(paths.map(shellWord).join(" ") + " ");
    this.term.focus();
  }

  /** A paste of files or an image, as the pasteboard holds it (Clip in
   *  clip_app.rs). Nothing readable falls back to Claude's own Ctrl-V. */
  private async pasteClip(): Promise<void> {
    type Clip = { kind: "files"; paths: string[] } | { kind: "image"; path: string } | { kind: "text"; text: string } | { kind: "empty" };
    const c = await invoke<Clip>("clip_read").catch((err) => {
      this.say(`Couldn't read the clipboard: ${err}`);
      return null;
    });
    if (!c || this.id === null) return;
    if (c.kind === "files") this.term.paste(c.paths.map(shellWord).join(" ") + " ");
    else if (c.kind === "image") {
      this.term.paste(shellWord(c.path) + " ");
      this.say("Pasted image");
    } else if (c.kind === "text") this.term.paste(c.text);
    else this.send({ data: "\x16" }, true);
    this.term.focus();
  }

  /** Claude's prompt, read off the visible screen; the bash-mode chip
   *  follows it. */
  private readPrompt(): Prompt & { abs?: number } {
    const top = this.term.buffer.active.viewportY;
    const { rows, dim } = screenRows(this.term, top, top + this.term.rows);
    const p = findPrompt(rows, dim);
    this.promptNow = p.kind === "none" ? p : { ...p, abs: top + p.row + 1 };
    const bash = p.kind === "bash" && !!p.text && this.id !== null;
    this.bashChip.hidden = !bash;
    if (bash) {
      const rowPx = (this.term.element?.querySelector(".xterm-screen")?.clientHeight ?? this.screen.clientHeight) / Math.max(1, this.term.rows);
      this.bashChip.style.top = `${this.screen.offsetTop + p.row * rowPx + (rowPx - 18) / 2}px`;
    }
    this.placeHeld();
    return this.promptNow;
  }

  /** A short wait between keys, in order with them: Claude's prompt takes
   *  a `!` as bash mode only as a key of its own. */
  private pause(ms: number): void {
    this.keys = this.keys.then(() => new Promise((r) => setTimeout(r, ms)));
  }

  /** Whether Claude's prompt is empty, to type into; says why not. */
  private promptFree(): boolean {
    if (this.id === null) return false;
    const p = this.readPrompt();
    if (p.kind === "none") this.say("Claude's prompt isn't on screen");
    else if (p.kind !== "empty") this.say("Your prompt has text in it: send or clear it first");
    return p.kind === "empty";
  }

  /** Type `! cmd` into Claude's empty prompt and send it, as bash mode
   *  runs it: its output joins the conversation. A draft is never touched. */
  private runInChat(cmd: string): boolean {
    if (!this.promptFree()) return false;
    this.send({ data: "!" }, true);
    this.pause(80);
    this.send({ data: cmd }, true);
    this.pause(80);
    this.send({ data: "\r" }, true);
    this.term.focus();
    return true;
  }

  /** Type a line into Claude's empty prompt and send it ("continue", "/login"). */
  private typeLine(line: string): void {
    if (!this.promptFree()) return;
    this.send({ data: line }, true);
    this.pause(80);
    this.send({ data: "\r" }, true);
    this.term.focus();
  }

  /** Run `cmd` in the ⌘J shell, shown. */
  private runInShell(cmd: string): Promise<boolean> {
    const id = this.id;
    if (id === null) return Promise.resolve(false);
    const ran = this.keys.then(() => invoke("pty_shell_run", { id, cmd })).then(
      () => {
        this.say("Running in the ⌘J shell");
        return true;
      },
      (err) => {
        this.say(`Couldn't run it: ${err}`);
        return false;
      },
    );
    this.keys = ran;
    return ran;
  }

  /** The held banner sits just over Claude's prompt (the rule line above
   *  it), or at the pane's foot while the prompt is off screen. Folded to
   *  its strip, it sits on the rule's own row, so it hides one transcript
   *  row at most; opened, the card rises above the rule. */
  private placeHeld(): void {
    if (this.heldBanner.el.hidden) return;
    const p = this.promptNow;
    if (p.kind === "none") {
      this.heldBanner.el.style.bottom = "8px";
      return;
    }
    const rowPx = (this.term.element?.querySelector(".xterm-screen")?.clientHeight ?? this.screen.clientHeight) / Math.max(1, this.term.rows);
    const ruleTop = this.screen.offsetTop + Math.max(0, p.row - 1) * rowPx;
    const over = this.heldBanner.folded ? this.el.clientHeight - ruleTop - rowPx : this.el.clientHeight - ruleTop + 4;
    this.heldBanner.el.style.bottom = `${Math.max(8, over)}px`;
  }

  /** The Dock's answer to the command held in this pane (its card's
   *  buttons): the same as the banner's, on the record seen at `at`. */
  held(what: HeldAct, at: number): Promise<boolean> {
    return this.heldBanner.answer(what, at);
  }

  /** The pane on show in this terminal. */
  get pane(): string {
    return this.surface;
  }

  /** Attached to its pane's tty, so keys reach it. */
  get attached(): boolean {
    return this.id !== null;
  }

  /** Claude's prompt is in bash mode: its command goes to the ⌘J shell
   *  instead, and the prompt is cleared (out of bash mode too). */
  private bashToShell(): void {
    const p = this.readPrompt();
    if (p.kind !== "bash" || !p.text || this.id === null) return;
    const cmd = p.text;
    this.lineKey("C-e");
    this.lineKey("C-u");
    this.send({ data: "\x7f" }, true);
    this.runInShell(cmd);
  }

  /** ⌘+ / ⌘- / ⌘0: this pane's font size, kept for it. */
  private zoom(by: number): void {
    const now = this.term.options.fontSize ?? this.baseFont;
    const size = by === 0 ? this.baseFont : Math.max(8, Math.min(28, now + by));
    this.term.options.fontSize = size;
    saveFont(this.surface, by === 0 ? null : size);
    if (this.visible()) this.fitSafe();
    this.say(`${size} pt`);
  }

  /** The find bar's parts, hidden until ⌘F. */
  private buildFind(): void {
    this.find.className = "pane-find";
    this.find.hidden = true;
    this.find.setAttribute("role", "search");
    this.findInput.type = "search";
    this.findInput.placeholder = "Find in pane";
    this.findInput.setAttribute("aria-label", "Find in this pane");
    this.findCount.className = "pane-find-count";
    this.findCount.setAttribute("aria-live", "polite");
    const close = document.createElement("button");
    close.type = "button";
    close.className = "pane-find-close";
    close.setAttribute("aria-label", "Close find");
    close.innerHTML = '<svg viewBox="0 0 10 10" width="9" height="9" aria-hidden="true"><path d="M1 1l8 8M9 1l-8 8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';
    close.addEventListener("click", () => this.closeFind());
    this.find.append(this.findInput, this.findCount, close);
    // The bar's keys are its own: never the pane's, never the window's.
    this.find.addEventListener("keydown", (e) => {
      e.stopPropagation();
      if (e.key === "Escape") {
        e.preventDefault();
        this.closeFind();
      } else if (e.key === "Enter" || (e.metaKey && e.key.toLowerCase() === "g")) {
        e.preventDefault();
        this.findStep(!e.shiftKey);
      }
    });
    this.findInput.addEventListener("input", () => this.findStep(true, true));
    this.search.onDidChangeResults(({ resultIndex, resultCount }) => {
      const q = this.findInput.value;
      this.findCount.textContent = !q ? "" : resultCount === 0 ? "none" : resultIndex < 0 ? `${resultCount}` : `${resultIndex + 1} of ${resultCount}`;
    });
    this.el.append(this.find);
  }

  private openFind(): void {
    const picked = this.term.getSelection();
    if (picked && !picked.includes("\n")) this.findInput.value = picked;
    this.find.hidden = false;
    this.findInput.focus();
    this.findInput.select();
    if (this.findInput.value) this.findStep(true, true);
  }

  private closeFind(): void {
    this.find.hidden = true;
    this.search.clearDecorations();
    this.findCount.textContent = "";
    this.term.focus();
  }

  /** The next (or previous) match; `fresh` starts over from the bottom. */
  private findStep(next: boolean, fresh = false): void {
    const q = this.findInput.value;
    if (!q) {
      this.search.clearDecorations();
      this.findCount.textContent = "";
      return;
    }
    const css = getComputedStyle(this.el);
    // Matches wear the accent (the focus role), not amber: a match is not a
    // call. A tint of it marks every match; the current one is selected too, and
    // the selection's colour covers it.
    // As #rrggbb: the built CSS can shorten it to #rgb (Vite 8's minifier).
    const short = css.getPropertyValue("--accent").trim();
    const raw = /^#[0-9a-f]{3}$/i.test(short) ? "#" + [...short.slice(1)].map((x) => x + x).join("") : short;
    const accent = /^#[0-9a-f]{6}$/i.test(raw) ? raw : matchMedia("(prefers-color-scheme: dark)").matches ? "#7fbbb3" : "#2a8079";
    const opts = {
      incremental: fresh && next,
      decorations: { matchOverviewRuler: accent, activeMatchColorOverviewRuler: accent, matchBackground: accent + "55", activeMatchBackground: accent + "99" },
    };
    if (next) this.search.findNext(q, opts);
    else this.search.findPrevious(q, opts);
  }

  /** Show a short note over the pane for a moment. */
  say(text: string): void {
    this.note.textContent = text;
    this.note.hidden = false;
    clearTimeout(this.noteTimer);
    this.noteTimer = window.setTimeout(() => (this.note.hidden = true), 1400);
  }

  /** While tmux may be scrolled back: the pill, kept up to date, until it
   *  is not. Fullscreen Claude scrolls itself and never shows it. */
  private watchScroll(): void {
    if (this.pillTimer) return;
    const tick = async () => {
      const id = this.id;
      const s = id === null ? null : await invoke<{ scrolled: boolean; up: number; history: number }>("pty_scroll", { id }).catch(() => null);
      if (!s?.scrolled) {
        this.pill.hidden = true;
        this.pillTimer = 0;
        return;
      }
      this.pill.textContent = `${s.up.toLocaleString()} of ${s.history.toLocaleString()} lines up · back to bottom`;
      this.pill.hidden = false;
      this.pillTimer = window.setTimeout(() => void tick(), 300);
    };
    this.pillTimer = window.setTimeout(() => void tick(), 120);
  }

  /** Out of tmux's copy mode, at the bottom again. */
  private toBottom(): void {
    const id = this.id;
    this.scrolled = false;
    this.pill.hidden = true;
    if (id !== null) this.keys = this.keys.then(() => invoke("pty_leave_scroll", { id })).catch(() => {});
    this.term.focus();
  }

  /** A line-editing key, in order with typed keys, past any tmux prefix. */
  private lineKey(key: string): void {
    const id = this.id;
    if (id === null) return;
    if (this.scrolled) {
      this.scrolled = false;
      this.keys = this.keys.then(() => invoke("pty_leave_scroll", { id })).catch(() => {});
    }
    this.keys = this.keys.then(() => invoke("pty_line_key", { id, key })).catch(() => {});
  }

  /** The text a link range shows, on its first row. */
  private textAt(r: { start: { x: number; y: number }; end: { x: number; y: number } }): string {
    const row = this.term.buffer.active.getLine(r.start.y - 1)?.translateToString(true) ?? "";
    return row.slice(r.start.x - 1, r.end.y === r.start.y ? r.end.x : undefined);
  }

  /** The wheel, paced: while the program (tmux) takes the mouse, a
   *  trackpad's stream of events becomes one report per few rows of travel,
   *  not one per event. A short flick still sends one. */
  private wheel(e: WheelEvent): boolean {
    if (paced.has(e)) return true;
    this.stats.wheel();
    if (this.term.modes.mouseTrackingMode === "none" || !e.deltaY) return true;
    e.preventDefault();
    this.scrolled = true;
    this.watchScroll();
    const rowPx = this.screen.clientHeight / Math.max(1, this.term.rows);
    const dy = e.deltaMode === 1 ? e.deltaY * rowPx : e.deltaMode === 2 ? e.deltaY * this.screen.clientHeight : e.deltaY;
    const step = rowPx * ROWS_PER_REPORT;
    const now = performance.now();
    const fresh = now - this.wheelAt > 250 || Math.sign(dy) !== Math.sign(this.wheelLeft || dy);
    this.wheelAt = now;
    this.wheelLeft = fresh ? Math.sign(dy) * step : this.wheelLeft + dy;
    let n = Math.trunc(this.wheelLeft / step);
    this.wheelLeft -= n * step;
    for (; n !== 0; n -= Math.sign(n)) {
      const ev = new WheelEvent("wheel", {
        deltaY: Math.sign(n),
        deltaMode: WheelEvent.DOM_DELTA_LINE,
        clientX: e.clientX,
        clientY: e.clientY,
        bubbles: true,
        cancelable: true,
      });
      paced.add(ev);
      e.target?.dispatchEvent(ev);
    }
    return false;
  }

  /** Override for ⌘J: returns true if the host handled it (e.g. closing the
   *  chat drawer instead of toggling tmux's split inside it). */
  onShellKey: (() => boolean) | null = null;

  /** Fit the terminal to its container without throwing on transient layout
   *  or WebGL states. */
  private fitSafe(): void {
    if (!this.opened || this.screen.clientWidth === 0 || this.screen.clientHeight === 0) return;
    try {
      this.fit.fit();
    } catch {
      // Renderer or dimensions not ready yet; ResizeObserver will fit once settled.
    }
  }

  /** Its pane is a chat (`handover` opens it in a terminal) or not (null):
   *  the share chip offers the hand-over instead of a share. */
  shareChat(handover: (() => void) | null): void {
    this.share.chat(handover);
  }

  show(surface: string): void {
    if (surface === this.surface) return;
    this.detach();
    this.surface = surface;
    this.bg.watch(surface);
    this.stopBanner.watch(surface);
    this.heldBanner.watch(surface);
    this.share.watch(surface);
    this.cat.reset();
    delete this.el.dataset.agent;
    if (this.opened) this.term.reset();
    // Focus stays on the same terminal when it changes panes: say which.
    if (this.el.classList.contains("focused")) void invoke("notify_looking", { pane: surface }).catch(() => {});
    this.check();
  }

  stop(): void {
    this.bg.watch("");
    this.stopBanner.watch("");
    this.heldBanner.watch("");
    this.share.watch("");
    this.bang.hide();
    this.bashChip.hidden = true;
    this.detach();
    clearTimeout(this.fitTimer);
    this.fitTimer = 0;
    clearTimeout(this.dropGl);
    this.dropGl = 0;
    this.onPage = false;
    if (this.el.classList.contains("focused")) void invoke("notify_looking", { pane: null }).catch(() => {});
    this.surface = "";
    this.cat.reset();
    delete this.el.dataset.agent;
  }

  /** Claude's state in this pane (wall.rs's Tile.state) and when it began:
   *  the cursor turns amber and the cat peeks while it waits. */
  agentState(state: string, since: number): void {
    this.el.dataset.agent = state;
    this.cat.update(state, since);
    this.paintCursor();
  }

  focus(): void {
    this.term.focus();
  }

  private visible(): boolean {
    return this.el.isConnected && this.el.offsetParent !== null && !document.hidden && document.documentElement.dataset.appState !== "hidden";
  }

  private check(): void {
    if (!this.surface) return;
    if (this.visible()) {
      if (!this.onPage) {
        this.onPage = true;
        // Nothing polls them any more: a pane shown again reads its records.
        this.stopBanner.look();
        this.heldBanner.look();
        this.bg.look();
      }
      clearTimeout(this.letGo);
      clearTimeout(this.dropGl);
      this.letGo = this.dropGl = 0;
      if (!this.opened) {
        this.term.open(this.screen);
        // The textarea exists only once the terminal is open.
        this.term.textarea?.addEventListener("focus", () => {
          this.el.classList.add("focused");
          if (this.id !== null) void invoke("pty_seen", { id: this.id }).catch(() => {});
          // The notifier stays quiet about the pane you are in.
          void invoke("notify_looking", { pane: this.surface }).catch(() => {});
        });
        this.term.textarea?.addEventListener("blur", () => {
          this.el.classList.remove("focused");
          void invoke("notify_looking", { pane: null }).catch(() => {});
        });
        this.opened = true;
        this.applyRenderer();
      }
      // Its GPU drawing, given up while unseen, comes back first: an attach
      // that follows draws through it (review f2).
      if (this.glDropped) {
        this.glDropped = false;
        this.applyRenderer();
      }
      if (this.id === null && !this.attaching) void this.attach();
    } else {
      this.onPage = false;
      if (this.id !== null && !this.letGo) this.letGo = window.setTimeout(() => !this.visible() && this.detach(), DETACH_AFTER);
      if (this.webgl && !this.dropGl)
        this.dropGl = window.setTimeout(() => {
          this.dropGl = 0;
          if (this.visible() || !this.webgl) return;
          this.webgl.dispose();
          this.webgl = null;
          this.glDropped = true;
        }, GL_AFTER);
    }
  }

  /** Take the look for the appearance now in force (it just changed). */
  retheme(): void {
    this.theme();
  }

  /** seamux's terminal colours for the mode in force, at once; then the
   *  font a Ghostty config names, if any, when it comes. A plain grey
   *  stands in only if the stylesheet has no --term-* tokens. */
  private theme(): void {
    const theme = colours();
    if (theme) {
      this.baseTheme = theme;
      this.el.style.background = theme.background;
    } else if (!this.baseTheme?.background) {
      this.baseTheme = { background: "#1e1e1e", foreground: "#dddddd", cursor: "#dddddd", selectionBackground: "#5a6a7a" };
    }
    this.cursorKey = "";
    this.paintCursor();
    void configFont().then((f) => {
      if (f?.fontFamily) this.term.options.fontFamily = `"${f.fontFamily.replace(/"/g, "")}", ${FONT}`;
      if (f?.fontSize) this.baseFont = Math.min(f.fontSize, 13);
      this.term.options.fontSize = savedFont(this.surface) ?? this.baseFont;
      if (this.visible()) this.fitSafe();
    });
  }

  private async attach(): Promise<void> {
    this.attaching = true;
    let again = false;
    const surface = this.surface;
    const gen = ++this.gen;
    try {
      // Wait one frame if the container just became visible and has not laid
      // out yet (e.g. the ⌘J drawer unhiding), so we attach at its real size.
      if (this.screen.clientWidth === 0 || this.screen.clientHeight === 0) {
        await new Promise<void>((r) => requestAnimationFrame(() => r()));
        if (gen !== this.gen || surface !== this.surface || !this.visible()) {
          again = gen !== this.gen || surface !== this.surface;
          return;
        }
      }
      this.theme();
      this.fitSafe();
      const [cols, rows] = [this.term.cols, this.term.rows];
      const ch = new Channel<unknown>((m) => this.data(m, gen));
      const id = await invoke<number>("pty_attach", { surfaceId: surface, cols, rows, frames: this.lab.get().frames, onData: ch });
      if (gen !== this.gen || surface !== this.surface || !this.visible()) {
        void invoke("pty_detach", { id });
        // Nothing polls any more: a pane changed or shown again while this
        // attach ran (its check saw `attaching` and waited) looks now.
        again = true;
        return;
      }
      this.id = id;
      void invoke("pty_seen", { id }).catch(() => {});
      // Resized while it attached: tell tmux the size it has now.
      if (this.term.cols !== cols || this.term.rows !== rows) void invoke("pty_resize", { id, cols: this.term.cols, rows: this.term.rows }).catch(() => {});
      // Force a clean repaint so a WebGL canvas coming back from display:none
      // never stays blank.
      try {
        this.webgl?.clearTextureAtlas();
        this.term.refresh(0, Math.max(0, this.term.rows - 1));
      } catch {
        /* fallback renderer handles it */
      }
    } catch {
      if (gen === this.gen && surface === this.surface) this.onExit();
      else again = true;
    } finally {
      this.attaching = false;
      if (again) this.check();
    }
  }

  private data(m: unknown, gen: number): void {
    if (gen !== this.gen) return;
    if (!(m && typeof m === "object" && "exit" in m)) this.stats.piece();
    if (m instanceof ArrayBuffer) this.term.write(new Uint8Array(m));
    else if (m instanceof Uint8Array) this.term.write(m);
    else if (Array.isArray(m)) this.term.write(Uint8Array.from(m as number[]));
    else if (m && typeof m === "object" && (m as { exit?: boolean }).exit) {
      this.id = null;
      this.onExit();
    }
  }

  private detach(): void {
    this.gen++;
    this.mouseLink = null;
    if (this.id !== null) void invoke("pty_detach", { id: this.id }).catch(() => {});
    this.id = null;
    clearTimeout(this.letGo);
    this.letGo = 0;
  }

  /** The app's keys stay the app's: Command keys (⌘Esc leaves) but the
   *  pane's own (line editing in CMD_KEYS, ⌘+/⌘- font size, ⌘J the
   *  companion shell), and a
   *  second Esc within a moment (two would open Claude's Rewind). */
  private key(e: KeyboardEvent): boolean {
    if (e.type !== "keydown") return true;
    const enter = enterSequence(e);
    if (enter) {
      e.preventDefault();
      this.send({ data: enter }, true);
      return false;
    }
    const word = altArrow(e);
    if (word) {
      e.preventDefault();
      this.send({ data: word }, true);
      return false;
    }
    if (e.metaKey) {
      if (e.key === "Escape") this.term.blur();
      if (e.altKey && !e.ctrlKey && !e.shiftKey && e.code === "KeyL") {
        // ⌥⌘L: the scroll lab, shown or hidden.
        e.preventDefault();
        this.labPanel.toggle();
        return false;
      }
      const plain = !e.ctrlKey && !e.altKey;
      if (plain && e.shiftKey && e.key === "Enter") {
        // ⇧⌘↩: a bash-mode command runs in the ⌘J shell instead.
        e.preventDefault();
        if (this.readPrompt().kind === "bash") this.bashToShell();
        return false;
      }
      if (plain && !e.shiftKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        this.openFind();
        return false;
      }
      if (plain && e.key.toLowerCase() === "g" && !this.find.hidden) {
        // ⌘G / ⇧⌘G: the next or previous match, as in other Mac apps.
        e.preventDefault();
        this.findStep(!e.shiftKey);
        return false;
      }
      if (plain && (e.key === "=" || e.key === "+" || e.key === "-" || e.key === "0")) {
        e.preventDefault();
        this.zoom(e.key === "-" ? -1 : e.key === "0" ? 0 : 1);
        return false;
      }
      if (plain && !e.shiftKey && e.key.toLowerCase() === "j") {
        // ⌘J: the companion shell under Claude, shown or hidden.
        e.preventDefault();
        if (this.onShellKey?.()) return false;
        const id = this.id;
        if (id !== null) void invoke<boolean>("pty_shell", { id }).catch((err) => this.say(`No shell: ${err}`));
        return false;
      }
      const key = plain && !e.shiftKey ? CMD_KEYS[e.key] : undefined;
      if (key) {
        e.preventDefault();
        this.lineKey(key);
      }
      return false;
    }
    if (e.key === "Escape" && !e.ctrlKey && !e.altKey && !e.shiftKey) {
      const now = performance.now();
      if (e.repeat || now - this.escAt < 600) {
        this.escAt = 0;
        this.term.blur();
        e.preventDefault();
        return false;
      }
      this.escAt = now;
    }
    return true;
  }
}

/** Whether a surface is tmux-backed, kept for a moment: it changes only when
 *  a session is started or closed. */
const nativeCache = new Map<string, { v: boolean; at: number }>();
const CACHE_MS = 10_000;

async function isNative(surface: string): Promise<boolean> {
  const c = nativeCache.get(surface);
  if (c && performance.now() - c.at < CACHE_MS) return c.v;
  const v = await invoke<boolean>("pty_native", { surfaceId: surface }).catch(() => false);
  nativeCache.set(surface, { v, at: performance.now() });
  return v;
}

/** One pane's terminal: native where it is tmux-backed, "plain" otherwise
 *  (nothing drawn; the caller says why), and a chat pane's feed and
 *  composer (chat.ts) in "chat", with its tmux terminal beside them while
 *  the Terminal toggle is on. */
export class TermSlot {
  /** The live terminal failed (true) or came back (false). */
  onTrouble: (bad: boolean) => void = () => {};
  /** It switched between native and plain. */
  onMode: () => void = () => {};
  el = document.createElement("div");
  private native = new NativeTerm();
  private mode: "" | "plain" | "native" | "chat" = "";
  /** A chat pane's view, made the first time one is shown. */
  private chatView: ChatView | null = null;
  /** The chat's own Share chip, in the chat column's top-right: the
   *  terminal's chip is off the page while the pane is a chat (plan
   *  chat-share), or beside it watching the same pane. */
  private chatShare: ShareChip | null = null;
  /** Under the chat's composer: Claude's background shells there (the
   *  terminal's own strip shows only with the Terminal toggle on). */
  private chatBg: BgStrip | null = null;
  /** Beside the chat: its relay's terminal, while the toggle is on. */
  private side = document.createElement("div");
  private termOn = false;
  /** The side shows the chat's companion shell, under the chat (command
   *  mode's drawer), rather than the relay's terminal beside it. */
  private drawer = false;
  /** The drawer's bar: what it is, and Hide. */
  private sideBar = document.createElement("div");
  /** Something the chat says outside its feed. */
  onNote: (m: string) => void = () => {};
  private surface = "";
  private gen = 0;
  /** Serializes chat_shell_show(on: true/false) so quick ⌘J toggles never race
   *  in tmux, and drops stale openShell() completions. */
  private shellChain: Promise<unknown> = Promise.resolve();
  private shellGen = 0;
  private shellPending = false;
  /** Whether this slot's chat attaches to the workflow rail and cards. False
   *  for the Bosun, which is never a workflow (attaching a second ChatView
   *  would also steal the singleton rail from the Sheet's chat). */
  private workflow: boolean;

  constructor(opts: { workflow?: boolean } = {}) {
    this.workflow = opts.workflow ?? true;
    this.el.className = "term-slot";
    this.side.className = "chat-side";
    this.sideBar.className = "chat-side-bar";
    const label = document.createElement("span");
    label.textContent = "Shell · the chat's commands run here";
    const hide = document.createElement("button");
    hide.type = "button";
    hide.className = "chat-side-hide";
    hide.textContent = "Hide";
    hide.title = "Hide the shell (it keeps running)";
    hide.addEventListener("click", () => {
      this.toggleTerm();
      this.chatView?.focus();
    });
    this.sideBar.append(label, hide);
    // On a plain pane, look again now and then: a pane can become tmux-backed
    // (a session attached there) or come back from a failed attach.
    // A plain pane turns tmux-backed when a session attaches there, which the
    // hub hears as the registry changing (hub:reg); the window coming back
    // looks too.
    const again = () => {
      // The slot is hidden while plain, so ask whether it is still on the page.
      if (this.mode !== "plain" || !this.surface || !this.el.isConnected) return;
      this.recheck();
    };
    void listen("hub:reg", again);
    onShown(again);
    // ⌘J while focused inside the chat's drawer closes the drawer instead of
    // toggling tmux's pane split inside it.
    this.native.onShellKey = () => {
      if (this.mode !== "chat") return false;
      this.toggleTerm();
      this.chatView?.focus();
      return true;
    };
    // The client ended (the session closed): the pane is plain now.
    this.native.onExit = () => {
      nativeCache.set(this.surface, { v: false, at: performance.now() });
      if (this.mode === "native") this.use("plain");
      // The chat's terminal went: the chat stays, the toggle goes off.
      if (this.mode === "chat" && this.termOn) {
        this.termOn = false;
        this.drawer = false;
        this.el.classList.remove("drawer");
        this.side.hidden = true;
        // Its strip went with it: the chat's own tray shows the shells again.
        this.chatBg?.watch(this.surface);
        this.chatBg?.look();
        this.onMode();
      }
    };
  }

  /** Show `surface`: its chat when `chat` gives the pane's folder (its
   *  Tile has view "chat"), else its terminal. */
  show(surface: string, chat?: { cwd: string }): void {
    if (surface === this.surface && !!chat === (this.mode === "chat")) {
      if (chat) this.chatView?.show(surface, chat.cwd);
      return;
    }
    this.leaveDrawer();
    this.surface = surface;
    this.agent = null;
    const g = ++this.gen;
    if (chat) return this.useChat(chat.cwd);
    void isNative(surface).then((v) => g === this.gen && this.use(v ? "native" : "plain"));
  }

  /** Asked to hand the shown chat over to a terminal (its share chip's
   *  Switch to terminal), running slash `command` there first when given
   *  (one only a terminal runs). */
  onHandover: (command?: string) => void = () => {};

  /** Whether a chat pane is shown. */
  isChat(): boolean {
    return this.mode === "chat";
  }

  /** Whether the chat's terminal shows beside it. */
  termShown(): boolean {
    return this.mode === "chat" && this.termOn;
  }

  /** Show or hide the chat's tmux terminal beside it: the relay's pane
   *  (the drawer's shell goes back behind it). */
  toggleTerm(): void {
    if (this.mode !== "chat") return;
    this.termOn = !this.termOn;
    if (this.drawer || this.termOn || this.shellPending) this.relayPane();
    this.drawSide();
    this.onMode();
  }

  /** Run `chat_shell_show` after any earlier call finishes so tmux zoom/select
   *  never races across rapid ⌘J toggles. */
  private shellShow(surface: string, on: boolean): Promise<boolean> {
    const p = this.shellChain.then(
      () => invoke<boolean>("chat_shell_show", { surfaceId: surface, on }),
      () => invoke<boolean>("chat_shell_show", { surfaceId: surface, on }),
    );
    this.shellChain = p.catch(() => {});
    return p;
  }

  /** The chat's terminal shows the relay's pane again, beside the chat. */
  private relayPane(): void {
    if (!this.drawer && !this.termOn && !this.shellPending) return;
    const had = this.drawer || this.shellPending;
    this.drawer = false;
    this.shellPending = false;
    this.el.classList.remove("drawer");
    this.shellGen++;
    if (had || this.termOn) void this.shellShow(this.surface, false).catch(() => {});
  }

  /** Leaving the chat: its shell goes back behind the relay's pane, so
   *  what types into the pane (a handover) reaches the relay's. */
  private leaveDrawer(): void {
    this.shellGen++;
    const had = this.drawer || this.shellPending;
    this.shellPending = false;
    if (had && this.surface) void this.shellShow(this.surface, false).catch(() => {});
    // The drawer was this chat's: the next one starts without a terminal
    // open (its relay's log is not what the drawer showed).
    if (this.drawer) {
      this.termOn = false;
      this.side.hidden = true;
    }
    this.drawer = false;
    this.el.classList.remove("drawer");
  }

  /** Show the chat's companion shell under the chat, with the keys
   *  (command mode's Shell, or a program that takes the whole screen). */
  openShell(): void {
    if (this.mode !== "chat") return;
    const surface = this.surface;
    const sg = ++this.shellGen;
    this.shellPending = true;
    void this.shellShow(surface, true).then(
      () => {
        if (sg !== this.shellGen) return;
        this.shellPending = false;
        if (surface !== this.surface || this.mode !== "chat") return;
        const was = this.drawer;
        this.drawer = true;
        this.el.classList.add("drawer");
        // tmux swapped which pane the window shows, and the drawer is a
        // new shape: a terminal still attached from before kept the relay's
        // lines in its scrollback, under the shell's (repeated text). Attach
        // again, on a clean screen, at the drawer's size.
        if (!was && this.termOn) this.native.stop();
        const on = this.termOn;
        this.termOn = true;
        this.drawSide();
        if (!on) this.onMode();
        this.native.focus();
      },
      (e) => {
        if (sg === this.shellGen) {
          this.shellPending = false;
          this.onNote(`No shell: ${e}`);
        }
      },
    );
  }

  private drawSide(): void {
    this.side.hidden = !this.termOn;
    if (this.termOn) {
      if (this.native.el.parentElement !== this.side) this.side.replaceChildren(this.sideBar, this.native.el);
      this.native.show(this.surface);
      if (this.agent) this.native.agentState(this.agent.state, this.agent.since);
    } else this.native.stop();
    // The chat's shells tray, unless the terminal beside it shows its own.
    // Called once the chat is on the page, so its first read is not skipped.
    this.chatBg?.watch(this.termOn ? "" : this.surface);
    this.chatBg?.look();
  }

  /** The session the shown chat runs ("" when not a chat, or not known yet). */
  chatSession(): string {
    return this.mode === "chat" ? this.chatView?.session() ?? "" : "";
  }

  /** The chat's view, its shells tray and share chip, made once. */
  private makeChat(): void {
    const view = new ChatView();
    view.onNote = (m) => this.onNote(m);
    view.onUndoable = (text, undo) => say(text, { label: "Undo", run: () => void undo().then((m) => say(m), (e) => say(`Couldn't undo: ${String(e)}`, undefined, true)) });
    view.onTerminal = (command) => this.onHandover(command);
    view.onShell = () => this.openShell();
    // ⌘J in the chat, as in a terminal: the shell under it, shown or hidden
    // (the toolbar's Split terminal).
    view.el.addEventListener("keydown", (e) => {
      if (e.defaultPrevented || e.isComposing || !e.metaKey || e.shiftKey || e.altKey || e.ctrlKey || e.key.toLowerCase() !== "j") return;
      e.preventDefault();
      if (this.termShown()) this.toggleTerm();
      else this.openShell();
    });
    // A shell stopped here leaves the tray; focus goes back to the composer.
    const bg = new BgStrip((t) => this.onNote(t), { dropStopped: true, refocus: () => this.chatView?.focus() });
    const share = new ShareChip(view.el);
    share.chat(() => this.onHandover());
    view.el.append(bg.el, bg.list, ...share.parts);
    // Its phase rail, workflow cards and page follow: attached last, so a
    // part above that failed leaves no attached view behind.
    if (this.workflow) chatFlow.attach(view);
    // Kept only once whole, so a part that failed is made again next time.
    this.chatView = view;
    this.chatBg = bg;
    this.chatShare = share;
  }

  private useChat(cwd: string): void {
    if (!this.chatView) {
      try {
        this.makeChat();
      } catch (e) {
        // No chat to show: the pane's terminal stays, and says why.
        this.onNote(`The chat did not open: ${e}`);
        return;
      }
    }
    const view = this.chatView!;
    this.native.stop();
    // The chat's page first, and the mode with it: a chat that fails to show
    // below must not leave the pane's terminal up, frozen, under a toolbar
    // that already reads as a chat (its Split terminal then did nothing).
    this.el.classList.add("chat");
    // Only reparent when entering chat mode: replaceChildren detaches view.el
    // even when it is already here, resetting feed.scrollTop to 0 before
    // view.show() snapshots the outgoing chat's ghost.
    if (this.el.childElementCount !== 2 || this.el.firstElementChild !== view.el || this.el.lastElementChild !== this.side) {
      this.el.replaceChildren(view.el, this.side);
    }
    // The mode before the callbacks: one that shows this pane again (the
    // Bosun redraws on onTrouble) must find it already a chat.
    const was = this.mode;
    this.mode = "chat";
    try {
      this.native.shareChat(() => this.onHandover());
      this.chatShare?.watch(this.surface);
      view.show(this.surface, cwd);
    } catch (e) {
      // Let it go, so the pane's next show tries the whole chat again.
      try {
        view.stop();
      } catch {
        /* the note below says it did not open */
      }
      this.onNote(`The chat did not open: ${e}`);
    }
    this.drawSide();
    this.onTrouble(false);
    if (was !== "chat") this.onMode();
  }



  /** Look again now whether the pane is tmux-backed. */
  recheck(): void {
    if (!this.surface || this.mode === "chat") return;
    nativeCache.delete(this.surface);
    const g = this.gen;
    void isNative(this.surface).then((v) => v && g === this.gen && this.mode !== "native" && this.use("native"));
  }

  stop(): void {
    this.gen++;
    this.leaveDrawer();
    this.native.stop();
    this.chatView?.stop();
    this.chatBg?.watch("");
    this.chatShare?.watch("");
    this.el.classList.remove("chat");
    this.mode = "";
    this.surface = "";
  }

  /** The pane's Claude state, for the native terminal's cursor and cat. Kept,
   *  because show() learns asynchronously whether the pane is native and the
   *  native terminal forgets its state when it is shown: without it the
   *  cursor and cat stayed blank until the next tile push, up to 2s. */
  private agent: { state: string; since: number } | null = null;
  /** The workspace's colour, for the native terminal's cursor. */
  wsColor(hex: string): void {
    this.native.wsColor(hex);
  }
  agentState(state: string, since: number): void {
    this.agent = { state, since };
    this.native.agentState(state, since);
  }

  /** Whether the pane is drawn natively (a tmux-backed session). */
  isNative(): boolean {
    return this.mode === "native";
  }

  /** Whether the pane's kind is known yet. */
  ready(): boolean {
    return this.mode !== "";
  }

  focus(): void {
    if (this.mode === "native") this.native.focus();
    else if (this.mode === "chat") this.chatView?.focus();
  }

  /** Put `text` in the shown chat's composer; false when no chat shows. */
  draft(text: string): boolean {
    if (this.mode !== "chat" || !this.chatView) return false;
    this.chatView.draft(text);
    return true;
  }

  private use(mode: "plain" | "native"): void {
    if (this.mode === "chat") {
      this.leaveDrawer();
      this.native.shareChat(null);
      this.chatShare?.watch("");
      this.chatView?.stop();
      this.chatBg?.watch("");
      this.el.classList.remove("chat");
    }
    if (mode === "native") {
      if (this.mode !== "native") this.el.replaceChildren(this.native.el);
      this.native.show(this.surface);
      if (this.agent) this.native.agentState(this.agent.state, this.agent.since);
      this.onTrouble(false);
    } else {
      this.native.stop();
      this.el.replaceChildren();
      // Nothing live to show: the caller falls back to the pane's last lines.
      this.onTrouble(true);
    }
    const was = this.mode;
    this.mode = mode;
    if (was !== mode) this.onMode();
  }
}
