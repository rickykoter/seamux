// A terminal on the phone (plan phone-access): the pane's own tmux session,
// drawn at the width it has on the Mac and panned with a finger. Fit to phone
// asks the Mac for this screen's width instead (pty_fit), until it is turned
// off, the terminal is left or the connection goes. Keys come from a row a
// touch keyboard lacks, from the line under it, or typed straight into the
// screen after a tap on it.
import "@xterm/xterm/css/xterm.css";
import "./pane.css";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { Terminal, type ITheme } from "@xterm/xterm";
import { Channel, invoke } from "@tauri-apps/api/core";
import { findPrompt } from "./bang";
import { HeldBanner } from "./heldbanner";
import { button, el, icon, say as put, sheet } from "./phone_dom";
import { screenRows } from "./termrows";
import { say } from "./tuck";

/** Less than this is the browser's own bar coming and going. */
const KEYBOARD = 120;
/** How often the Mac is asked how wide the terminal is now. */
const SIZE_MS = 2000;
/** Between tries to attach again. */
const AGAIN_MS = 1000;
/** A write typed this long ago still brings the cursor into view. */
const TYPED_MS = 1000;
/** Claude's prompt takes a line and its Enter as two keys, this far apart. */
const ENTER_MS = 80;
const HISTORY = 2000;

const words = (e: unknown) => (e instanceof Error ? e.message : String(e));
const wait = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const plain = (s: string) => s.replace(/\x1b(\][^\x07\x1b]*(\x07|\x1b\\)|\[[0-9;:?]*[ -/]*[@-~]|.)/g, "");

/** The terminal's colours (everforest.css), in the mode in force. */
function colours(): ITheme {
  const cs = getComputedStyle(document.documentElement), v = (k: string) => cs.getPropertyValue(`--term-${k}`).trim();
  const names = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];
  const t: Record<string, string> = { background: v("bg"), foreground: v("text"), cursor: v("cursor"), cursorAccent: v("cursor-text"), selectionBackground: v("selection"), selectionForeground: v("selection-text") };
  for (let i = 0; i < 16; i++) t[i < 8 ? names[i] : `bright${names[i - 8][0].toUpperCase()}${names[i - 8].slice(1)}`] = v(String(i));
  return t as ITheme;
}

/** What ctrl makes of a character, or null when it makes nothing. */
export function ctrlOf(c: string): string | null {
  const n = c.toUpperCase().charCodeAt(0);
  if (c === " ") return "\0";
  if (c === "?") return "\x7f";
  return c.length === 1 && n >= 64 && n < 96 ? String.fromCharCode(n - 64) : null;
}

/** What was put into `was` to make it `now`. */
export function added(was: string, now: string): string {
  let a = 0, z = 0;
  while (a < was.length && was[a] === now[a]) a++;
  while (z < was.length - a && was[was.length - 1 - z] === now[now.length - 1 - z]) z++;
  return now.slice(a, now.length - z);
}

/** What the screen says by itself: answers to tmux, and focus. */
const REPORT = /^\x1b(\[[?>]?[\d;]*[cRn]|\[\?[\d;]*\$y|\[[IO]|[P\]])/;

export class PhoneTerminal {
  readonly el = el("div", "term");
  private readonly view = el("div", "term-view");
  private readonly box = el("div", "term-box");
  private readonly told = el("p", "calm");
  private readonly fitBtn = button("ic term-fit", "", () => void this.setFit(!this.fit));
  private readonly backBtn = button("ic", "", () => void this.lookBack());
  private readonly keysEl = el("div", "keys");
  private readonly ctrlBtn = button("", "ctrl", () => this.setCtrl(!this.ctrl));
  private readonly line = el("input", "term-in");
  private readonly send = button("ic term-send", "", () => void this.sendLine());
  private readonly term: Terminal;
  private readonly held: HeldBanner;
  private surface = "";
  /** Grows with each terminal shown, so what an older one still says is dropped. */
  private gen = 0;
  private id: number | null = null;
  private fit = false;
  private ctrl = false;
  private away = false;
  private poll: ReturnType<typeof setInterval> | undefined;
  /** What came while the size was being asked: drawn once it is known. */
  private kept: Uint8Array[] | null = null;
  private keys = "";
  private sending: Promise<void> | null = null;
  private typedAt = 0;
  /** A key waits to go: the pane is first brought back to its end. */
  private leaves = false;
  /** The line before the change under way. */
  private was = { text: "", at: 0 };
  /** The page's full height at this width, and the screen's in it: with the
   *  keyboard up both are less. */
  private full = { w: 0, h: 0, view: 0 };
  /** The row the cursor is on is in view, so new output keeps it there. */
  private follows = true;

  constructor() {
    this.term = new Terminal({ fontFamily: "ui-monospace, 'Roboto Mono', 'Droid Sans Mono', Menlo, monospace", fontSize: 13, lineHeight: 1.25, cursorBlink: false, scrollback: 0, allowProposedApi: true, theme: colours() });
    this.term.loadAddon(new Unicode11Addon());
    this.term.unicode.activeVersion = "11";
    matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => (this.term.options.theme = colours()));
    this.term.onData((d) => this.typed(d));
    // The screen is panned by its box; a tap on it is for typing into it.
    this.view.addEventListener("click", () => this.id !== null && this.term.focus());
    this.view.addEventListener("scroll", () => (this.follows = this.cursorSeen()));
    // A paste into the screen, by the keyboard's own button.
    this.view.addEventListener("paste", (e) => this.pasted(e), true);

    this.held = new HeldBanner({
      ready: () => this.promptFree(),
      chat: (cmd) => {
        if (!this.promptFree()) return false;
        void this.inTurn(["!", cmd, "\r"]);
        return true;
      },
      shell: (cmd) => invoke("pty_shell_run", { id: this.id, cmd }).then(() => (say("Running in the shell under Claude"), true), (e) => (say(`Couldn't run it: ${words(e)}`), false)),
      copy: (cmd) => void navigator.clipboard.writeText(cmd).then(() => say("Copied"), () => say("Couldn't copy")),
      say: (t) => say(t),
      shellName: "the shell",
    });

    this.fitBtn.append(icon("fit"));
    this.fitBtn.setAttribute("aria-label", "Fit to phone");
    this.fitBtn.setAttribute("aria-pressed", "false");
    this.backBtn.append(icon("past"));
    this.backBtn.setAttribute("aria-label", "Look back");
    this.keysEl.setAttribute("role", "group");
    this.keysEl.setAttribute("aria-label", "Keys");
    const key = (name: string, label: string, seq: () => string) => {
      const b = button("", label, () => this.key(seq()));
      b.setAttribute("aria-label", name);
      return b;
    };
    const arrow = (c: string) => () => {
      if (this.ctrl) return `\x1b[1;5${c}`;
      return `\x1b${this.term.modes.applicationCursorKeysMode ? "O" : "["}${c}`;
    };
    const enter = key("Enter", "⏎", () => "\r");
    enter.className = "enter";
    this.ctrlBtn.setAttribute("aria-label", "Control, held for one key");
    this.ctrlBtn.setAttribute("aria-pressed", "false");
    this.keysEl.append(
      key("Escape", "esc", () => "\x1b"), key("Tab", "tab", () => "\t"), key("Shift Tab", "⇧tab", () => "\x1b[Z"), this.ctrlBtn,
      key("Up", "↑", arrow("A")), key("Down", "↓", arrow("B")), key("Left", "←", arrow("D")), key("Right", "→", arrow("C")),
      button("", "paste", () => void this.paste()), enter,
    );
    // A key pressed keeps the keyboard as it is, up or down.
    for (const x of [this.keysEl, this.send]) x.addEventListener("pointerdown", (e) => e.preventDefault());
    for (const x of [this.keysEl, this.send]) x.addEventListener("mousedown", (e) => e.preventDefault());

    const row = el("form", "term-line");
    for (const [k, v] of Object.entries({ type: "text", placeholder: "Type a line", "aria-label": "A line for the terminal", autocapitalize: "off", autocomplete: "off", autocorrect: "off", spellcheck: "false", enterkeyhint: "send" })) this.line.setAttribute(k, v);
    this.send.setAttribute("aria-label", "Send the line with Enter");
    this.send.append(icon("right"));
    row.append(this.fitBtn, this.backBtn, this.line, this.send);
    row.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.sendLine();
    });
    // ctrl then a letter is a key, wherever the letter is typed.
    this.line.addEventListener("beforeinput", (e) => {
      if (!this.ctrl || !e.data || !e.cancelable) return;
      // More than a letter is a paste or a word picked: text, not a key.
      if ([...e.data].length > 1) return this.setCtrl(false);
      e.preventDefault();
      this.typed(e.data);
    });
    // A touch keyboard may offer no chance to refuse a letter, and tells of
    // the whole word it is in. The line goes back to what it was, and what
    // was added to it is the key.
    this.line.addEventListener("beforeinput", () => (this.was = { text: this.line.value, at: this.line.selectionStart ?? 0 }));
    this.line.addEventListener("input", () => {
      if (!this.ctrl) return;
      const { text, at } = this.was, c = added(text, this.line.value);
      if (!c) return;
      if ([...c].length > 1) return this.setCtrl(false);
      this.line.value = text;
      this.line.setSelectionRange(at, at);
      this.typed(c);
    });
    this.line.addEventListener("paste", (e) => this.pasted(e));
    this.view.append(this.box);
    this.el.append(this.view, this.told, this.held.el, this.keysEl, row);
    this.quiet("Opening the terminal…");
    addEventListener("resize", () => this.measure());
    this.measure();
  }

  /** Show `surface`'s terminal. */
  show(surface: string): void {
    if (surface === this.surface) return;
    this.stop();
    this.surface = surface;
    if (!this.term.element) this.term.open(this.box);
    // The page behind the screen's own box takes every touch.
    this.term.textarea?.setAttribute("aria-label", "The terminal's screen");
    this.quiet("Opening the terminal…");
    this.held.watch(surface);
    void this.attach(this.gen);
  }

  /** Leave it: the Mac has its width back. */
  stop(): void {
    if (!this.surface) return;
    this.surface = "";
    this.gen++;
    this.held.watch("");
    this.gone();
    this.term.reset();
    this.setCtrl(false);
    this.line.value = "";
  }

  offline(away: boolean): void {
    this.away = away;
    this.enable();
  }

  // ---- attached ----

  private async attach(gen: number): Promise<void> {
    while (gen === this.gen) {
      let ready = false;
      try {
        const data = new Channel<ArrayBuffer | { exit: boolean }>((m) => {
          if (gen !== this.gen) return;
          if (m instanceof ArrayBuffer) this.take(new Uint8Array(m));
          else if (ready) {
            // The connection went, or the session ended: try once more. Until
            // it is ready, what failed below says so.
            this.gone();
            void wait(AGAIN_MS).then(() => this.attach(gen));
          }
        });
        this.kept = [];
        const id = await invoke<number>("pty_attach", { surfaceId: this.surface, cols: 80, rows: 24, frames: null, onData: data });
        if (gen !== this.gen) return void invoke("pty_detach", { id }).catch(() => {});
        this.id = id;
        this.follows = true;
        this.term.reset();
        await this.size();
        if (this.id !== id) return;
        ready = true;
        this.quiet("");
        this.view.classList.remove("stale");
        this.enable();
        this.poll = setInterval(() => document.visibilityState === "visible" && void this.size(), SIZE_MS);
        void invoke("pty_seen", { id }).catch(() => {});
        // Something may have been held while this was away.
        this.held.look();
        return;
      } catch (e) {
        if (gen !== this.gen) return;
        // The link's own failures are Errors: there is no connection yet.
        if (!(e instanceof Error)) return this.quiet(`This terminal can't be opened: ${words(e)}`);
        await wait(AGAIN_MS);
      }
    }
  }

  /** Detached: the Mac let its width go with it. */
  private gone(): void {
    clearInterval(this.poll);
    if (this.id !== null) void invoke("pty_detach", { id: this.id }).catch(() => {});
    this.id = null;
    this.kept = null;
    this.keys = "";
    this.fit = false;
    // What it showed last stays, faded, until it is attached again.
    this.view.classList.add("stale");
    this.enable();
  }

  private quiet(text: string): void {
    put(this.told, text);
    this.told.hidden = !text;
    this.view.style.visibility = text ? "hidden" : "";
  }

  private enable(): void {
    const off = this.id === null || this.away;
    for (const b of this.el.querySelectorAll<HTMLButtonElement>(".keys button, .term-line button")) b.disabled = off;
    this.fitBtn.setAttribute("aria-pressed", String(this.fit));
  }

  /** Ask for the size this terminal has now, or, fitted, for this screen's.
   *  What tmux draws meanwhile waits, so it is drawn at the size it is for. */
  private async size(): Promise<void> {
    const id = this.id;
    if (id === null) return;
    this.kept ??= [];
    this.measure();
    try {
      const want = this.fit ? this.screenful() : null;
      const [cols, rows] = await invoke<[number, number]>("pty_fit", { id, cols: want?.[0] ?? null, rows: want?.[1] ?? null });
      if (id !== this.id) return;
      if (cols !== this.term.cols || rows !== this.term.rows) this.term.resize(cols, rows);
    } finally {
      if (id === this.id) {
        const all = this.kept ?? [];
        this.kept = null;
        all.forEach((b) => this.take(b));
      }
    }
  }

  private measure(): void {
    if (this.full.w !== innerWidth) this.full = { w: innerWidth, h: 0, view: 0 };
    this.full.h = Math.max(this.full.h, innerHeight);
    if (this.full.h - innerHeight < KEYBOARD) this.full.view = this.view.clientHeight;
  }

  /** The columns and rows this screen holds with the keyboard down, so that
   *  typing does not resize the window. */
  private screenful(): [number, number] {
    const c = this.cell();
    return [Math.floor((this.view.clientWidth - 16) / c.w), Math.floor(((this.full.view || this.view.clientHeight) - 8) / c.h)];
  }

  private cell(): { w: number; h: number } {
    const s = this.box.querySelector(".xterm-screen")!.getBoundingClientRect();
    return { w: s.width / this.term.cols || 8, h: s.height / this.term.rows || 16 };
  }

  private async setFit(on: boolean): Promise<void> {
    this.fit = on;
    this.enable();
    try {
      await this.size();
      this.view.scrollLeft = 0;
      this.reveal();
      say(on ? "Fitted: your Mac shows it at this width too, until you turn this off or leave" : "Your Mac has its own width back");
    } catch (e) {
      this.fit = false;
      this.enable();
      say(`Couldn't change the width: ${words(e)}`, undefined, true);
    }
  }

  private take(b: Uint8Array): void {
    if (this.kept) return void this.kept.push(b);
    this.term.write(b, () => this.follows && this.reveal());
  }

  private cursorSeen(): boolean {
    const c = this.cell(), y = this.term.buffer.active.cursorY * c.h;
    return y >= this.view.scrollTop - c.h && y + c.h <= this.view.scrollTop + this.view.clientHeight + c.h;
  }

  /** Bring the cursor into view, and its column too while typing. */
  private reveal(): void {
    const c = this.cell(), b = this.term.buffer.active, y = b.cursorY * c.h, x = b.cursorX * c.w, v = this.view;
    if (y + 3 * c.h > v.scrollTop + v.clientHeight) v.scrollTop = y + 3 * c.h - v.clientHeight;
    else if (y < v.scrollTop) v.scrollTop = Math.max(0, y - c.h);
    if (Date.now() - this.typedAt > TYPED_MS) return;
    if (x + 3 * c.w > v.scrollLeft + v.clientWidth) v.scrollLeft = x + 3 * c.w - v.clientWidth;
    else if (x < v.scrollLeft) v.scrollLeft = Math.max(0, x - 2 * c.w);
  }

  // ---- keys ----

  private setCtrl(on: boolean): void {
    this.ctrl = on;
    this.ctrlBtn.setAttribute("aria-pressed", String(on));
  }

  /** A key from the row. ctrl, if held, was for it. */
  private key(seq: string): void {
    this.setCtrl(false);
    void this.write(seq);
  }

  /** Typed into the screen, or a letter that ctrl is held for. */
  private typed(d: string): void {
    if (this.ctrl && !d.startsWith("\x1b")) {
      const c = ctrlOf(d);
      this.setCtrl(false);
      if (c !== null) d = c;
    }
    void this.write(d);
  }

  /** Keys go in the order they were pressed: while some are on their way,
   *  the next wait and go together. */
  private write(d: string): Promise<void> {
    if (this.id === null) return Promise.resolve();
    this.keys += d;
    // tmux asks the terminal things, and it answers: that is not typing.
    if (!REPORT.test(d)) this.leaves = true;
    this.typedAt = Date.now();
    this.follows = true;
    return (this.sending ??= (async () => {
      while (this.keys && this.id !== null) {
        const data = this.keys;
        this.keys = "";
        try {
          // Scrolled back on the Mac, tmux would take the keys for itself.
          if (this.leaves) {
            this.leaves = false;
            await invoke("pty_leave_scroll", { id: this.id });
          }
          await invoke("pty_write", { id: this.id, data });
        } catch (e) {
          this.keys = "";
          say(`Some keys may not have arrived: ${words(e)}`, undefined, true);
        }
      }
    })().finally(() => (this.sending = null)));
  }

  /** Each as a key of its own, a moment apart. */
  private async inTurn(all: string[]): Promise<void> {
    const id = this.id;
    for (const [i, d] of all.entries()) {
      if (i) await wait(ENTER_MS);
      if (id !== this.id) return;
      await this.write(d);
    }
  }

  private async sendLine(): Promise<void> {
    if (this.id === null || this.away) return;
    const text = this.line.value;
    this.line.value = "";
    this.setCtrl(false);
    await this.inTurn(text ? [text, "\r"] : ["\r"]);
  }

  private promptFree(): boolean {
    if (this.id === null) return false;
    const { rows, dim } = screenRows(this.term, 0, this.term.rows), p = findPrompt(rows, dim);
    if (p.kind === "none") say("Claude's prompt isn't on screen");
    else if (p.kind !== "empty") say("Claude's prompt has text in it: send or clear it first");
    return p.kind === "empty";
  }

  // ---- paste ----

  private pasted(e: ClipboardEvent): void {
    const text = e.clipboardData?.getData("text/plain") ?? "";
    if (e.currentTarget === this.line && !/[\r\n]/.test(text)) return;
    e.preventDefault();
    e.stopPropagation();
    this.offer(text);
  }

  private async paste(): Promise<void> {
    let text: string;
    try {
      text = await navigator.clipboard.readText();
    } catch {
      say("This browser didn't let the clipboard be read. Hold a finger on the line below and paste there.");
      return;
    }
    if (text) this.offer(text);
    else say("There is no text on the clipboard");
  }

  /** Paste one line; ask first about more, since each may run by itself. */
  private offer(text: string): void {
    this.setCtrl(false);
    if (!text) return;
    if (!/[\r\n]/.test(text)) return this.term.paste(text);
    const n = text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n").length, gen = this.gen;
    sheet(n > 1 ? `Paste ${n} lines?` : "Paste a line and its Enter?", (into, close) => {
      into.append(el("p", "", "A shell runs each line as it arrives."), el("pre", "cmd", text), button("go", n > 1 ? `Paste ${n} lines` : "Paste", () => {
        close();
        if (gen === this.gen) this.term.paste(text);
      }), button("txt", "Don't paste", close));
    });
  }

  /** What was printed, as text to scroll, select and copy. */
  private async lookBack(): Promise<void> {
    const id = this.id;
    let past = "";
    try {
      past = plain(await invoke<string>("pty_history", { id, lines: HISTORY }));
    } catch (e) {
      return say(`Couldn't read it: ${words(e)}`, undefined, true);
    }
    const now = screenRows(this.term, 0, this.term.rows).rows.map((r) => r.trimEnd()).join("\n").trimEnd();
    sheet("Look back", (into) => {
      const pre = el("pre", "past", [past.replace(/\r\n/g, "\n"), now].filter(Boolean).join("\n"));
      pre.tabIndex = 0;
      into.append(pre);
      requestAnimationFrame(() => (into.scrollTop = into.scrollHeight));
    });
  }
}
