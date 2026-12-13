// The chat's command mode on the page: a run's card in the feed (its
// command, live output in colour, how it ended, and Stop, Open shell, Send
// to Claude, Copy, Run again), and Run on Claude's suggestions (a shell
// code block, `! cmd`, inline code that starts with a program). chat.ts
// owns the composer's command mode and places the cards; chat_shell.ts
// reads commands and output with no DOM; seamux-app's chat_shell_app runs
// them in the pane's companion shell.
import { Channel, invoke } from "@tauri-apps/api/core";
import { localShell, type Chat, type Shell } from "./chat_model";
import { endWord, fenceCommand, History, inlineCommand, outputLines, plainOutput, sendText, took, wordsToAsk, type OutLine } from "./chat_shell";

/** What the card and the Run actions reach in the chat view. */
export type ShellHost = {
  surface(): string;
  cwd(): string;
  chat(): Chat;
  /** Redraw an entry already in the feed. */
  redraw(key: string): void;
  /** An entry placed or changed outside a relay line: draw it at the next frame. */
  touch(key: string): void;
  /** Put text in the composer for Claude (command mode off). */
  draft(text: string): void;
  /** Put a command in the composer in command mode, to edit before running. */
  edit(cmd: string): void;
  note(m: string): void;
  /** Show the companion shell in the drawer, with the keys. */
  openShell(): void;
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

const SVG = "http://www.w3.org/2000/svg";
/** A small stroked glyph: a play triangle, a pencil, a square, a box with an arrow. */
function glyph(d: string, filled = false): SVGSVGElement {
  const s = document.createElementNS(SVG, "svg");
  s.setAttribute("viewBox", "0 0 12 12");
  s.setAttribute("aria-hidden", "true");
  s.classList.add("chat-ico");
  if (filled) s.classList.add("fill");
  const p = document.createElementNS(SVG, "path");
  p.setAttribute("d", d);
  s.append(p);
  return s;
}
export const GLYPH = {
  run: "M3.5 2.5v7l6-3.5z",
  edit: "M2 10l.6-2.4L8 2.2 9.8 4 4.4 9.4zM7 3.2 8.8 5",
  stop: "M3.5 3.5h5v5h-5z",
  shell: "M1.5 2.5h9v7h-9zM3.5 5l1.5 1.2-1.5 1.2M6 7.5h2.5",
  send: "M6 10V2.5M2.5 6 6 2.5 9.5 6",
  again: "M9.5 6a3.5 3.5 0 1 1-1-2.5M9.5 1.8v2.2H7.3",
};

/** The most output a card draws while a run goes (its last part). */
const LIVE_DRAW = 64 * 1024;
/** How often a running card redraws as output comes. */
const LIVE_MS = 90;

/** Which words are programs on the person's PATH, as the app said. */
const known = new Map<string, boolean>();
const asking = new Set<string>();

/** A run this page is following: its output so far and how it ended. */
type Live = { out: string; surface: string; local: boolean; gone?: boolean; end?: { code: number | null; lost: boolean; ms: number }; src: object };

type Slots = { st: HTMLElement; acts: HTMLElement; out: HTMLPreElement; more: HTMLElement; sig: string; outSig: string };

/** The ANSI colour classes (chat.css: .af0–.af15, .ab0–.ab15). */
function runEl(text: string, s: OutLine[number]["style"]): Node {
  const keys = Object.keys(s);
  if (!keys.length) return document.createTextNode(text);
  const span = el("span", "", text);
  let fg = s.fg;
  let bg = s.bg;
  if (s.inv) [fg, bg] = [bg ?? "fgdef", fg ?? "bgdef"];
  const cls: string[] = [];
  const put = (v: number | string | undefined, kind: "f" | "b") => {
    if (v === undefined) return;
    if (typeof v === "number") cls.push(`a${kind}${v}`);
    else if (v === "fgdef") cls.push(kind === "f" ? "a-fdef" : "a-fbg");
    else if (v === "bgdef") cls.push(kind === "f" ? "a-ftext" : "a-bdef");
    else if (kind === "f") span.style.color = v;
    else span.style.backgroundColor = v;
  };
  put(fg, "f");
  put(bg, "b");
  if (s.b) cls.push("a-bold");
  if (s.dim) cls.push("a-dim");
  if (s.i) cls.push("a-it");
  if (s.u) cls.push("a-ul");
  span.className = cls.join(" ");
  return span;
}

/** Output as a terminal shows it, into `pre`. */
function drawOutput(pre: HTMLPreElement, text: string): void {
  const lines = outputLines(text);
  const frag = document.createDocumentFragment();
  lines.forEach((l, k) => {
    if (k) frag.append("\n");
    for (const r of l) frag.append(runEl(r.text, r.style));
  });
  pre.replaceChildren(frag);
  pre.hidden = lines.length === 0;
}

export class ShellPart {
  history = new History();
  private live = new Map<string, Live>();
  private timers = new Map<string, number>();
  private slots = new WeakMap<HTMLElement, Slots>();
  private menu: HTMLElement | null = null;

  private host: ShellHost;
  private root: HTMLElement;

  constructor(host: ShellHost, root: HTMLElement) {
    this.host = host;
    this.root = root;
  }

  /** Run `cmd` in this chat's shell; its card comes into the feed. False
   *  when it did not start (said why). */
  async run(cmd: string): Promise<boolean> {
    const surface = this.host.surface();
    const cwd = this.host.cwd();
    if (!surface || !cmd.trim()) return false;
    let id = "";
    const early: unknown[] = [];
    // This run's own channel: its lines count only while it feeds the entry.
    const mine = {};
    const ch = new Channel<unknown>((m) => (id ? this.heard(id, m, mine) : early.push(m)));
    let r: { id: string; local: boolean };
    try {
      r = await invoke<{ id: string; local: boolean }>("chat_shell_run", { surfaceId: surface, cwd, cmd, onOut: ch });
    } catch (e) {
      this.host.note(String(e));
      return false;
    }
    id = r.id;
    // The relay's entry may have come first and its card followed the run
    // already: that channel feeds it, and this one's lines would repeat it.
    if (!this.live.has(id)) this.live.set(id, { out: "", surface, local: r.local, src: mine });
    if (r.local && this.host.surface() === surface) {
      this.host.touch(localShell(this.host.chat(), { id, cmd, cwd, state: "run", code: null, out: "", more: 0, ms: 0 }));
    }
    for (const m of early) this.heard(id, m, mine);
    return true;
  }

  /** A line from a run this page follows. */
  private heard(id: string, m: unknown, src: object): void {
    let v: { t?: string; s?: string; code?: number | null; lost?: boolean; ms?: number };
    try {
      v = (typeof m === "string" ? JSON.parse(m) : m) as typeof v;
    } catch {
      return;
    }
    const l = this.live.get(id);
    if (!l || l.src !== src) return;
    if (v.t === "out" && v.s) {
      l.out += v.s;
      if (l.out.length > LIVE_DRAW * 4) l.out = l.out.slice(-LIVE_DRAW * 2);
      this.soon(id);
    } else if (v.t === "full") {
      if (this.host.surface() === l.surface) {
        this.host.openShell();
        this.host.note("That program takes the whole screen: it runs in the shell below the chat.");
      }
    } else if (v.t === "end") {
      l.end = { code: v.code ?? null, lost: !!v.lost, ms: v.ms ?? 0 };
      if (l.local && this.host.surface() === l.surface) {
        const c = this.host.chat();
        const it = c.index.get(`shell:${id}`)?.it;
        if (it && it.k === "shell") {
          const lines = l.out.split("\n");
          const keep = lines.slice(-400);
          this.host.touch(localShell(c, { ...it, state: l.end.lost ? "lost" : "done", code: l.end.code, out: keep.join("\n").slice(-48 * 1024), more: lines.length - keep.length, ms: l.end.ms }));
          // Its entry keeps the tail now: the page lets the rest go.
          this.live.delete(id);
        }
      }
      this.soon(id);
    }
  }

  /** Redraw run `id`'s card soon (output comes in bursts). */
  private soon(id: string): void {
    if (this.timers.has(id)) return;
    this.timers.set(
      id,
      window.setTimeout(() => {
        this.timers.delete(id);
        this.host.redraw(`shell:${id}`);
      }, LIVE_MS),
    );
  }

  /** A run still going that this page does not follow yet (it came back to
   *  the chat, or another window started it): follow it now. */
  private follow(it: Shell): void {
    if (this.live.has(it.id) || it.local) return;
    const src = {};
    const l: Live = { out: "", surface: this.host.surface(), local: false, src };
    this.live.set(it.id, l);
    const ch = new Channel<unknown>((m) => this.heard(it.id, m, src));
    void invoke<boolean>("chat_shell_follow", { id: it.id, onOut: ch }).then(
      (on) => {
        if (!on) {
          // Nothing here runs it (the app quit while it ran, so its end was
          // never told): it reads as lost, with its actions, not running.
          l.gone = true;
          l.end = { code: null, lost: true, ms: 0 };
          this.soon(it.id);
        }
      },
      () => {},
    );
  }

  // ---- the card ----

  draw(it: Shell): HTMLElement {
    const d = el("div", "chat-shell");
    const head = el("div", "chat-shell-head");
    const ps = el("span", "chat-shell-ps", "$");
    ps.setAttribute("aria-hidden", "true");
    const lines = it.cmd.split("\n");
    const cmd = el("code", "chat-shell-cmd", lines.length > 1 ? lines[0] : it.cmd);
    cmd.title = it.cmd;
    head.append(ps, cmd);
    if (lines.length > 1) head.append(el("span", "chat-shell-lines", `+${lines.length - 1} line${lines.length > 2 ? "s" : ""}`));
    const st = el("span", "chat-shell-st");
    st.setAttribute("aria-live", "polite");
    const acts = el("span", "chat-shell-acts");
    head.append(st, acts);
    const more = el("p", "chat-shell-more");
    const out = el("pre", "chat-shell-out");
    out.tabIndex = 0;
    out.setAttribute("aria-label", "Output");
    d.append(head, more, out);
    const slots: Slots = { st, acts, out, more, sig: "", outSig: "" };
    this.slots.set(d, slots);
    this.fill(d, slots, it);
    return d;
  }

  patch(d: HTMLElement, it: Shell): boolean {
    const slots = this.slots.get(d);
    if (!slots) return false;
    this.fill(d, slots, it);
    return true;
  }

  private fill(d: HTMLElement, s: Slots, it: Shell): void {
    if (it.state === "run") this.follow(it);
    const l = this.live.get(it.id);
    // A run this page started ends here before the relay says so.
    const state = it.state === "run" && l?.end ? (l.end.lost ? "lost" : "done") : it.state;
    const code = it.state === "run" && l?.end ? l.end.code : it.code;
    const ms = it.ms || l?.end?.ms || 0;
    // The relay's entry has the end and the tail: the live copy goes.
    if (it.state !== "run" && l) this.live.delete(it.id);
    const w = endWord(state, code);
    d.dataset.state = w.cls;
    const sig = `${state}|${code}|${ms}|${!!l?.gone}`;
    if (sig !== s.sig) {
      s.sig = sig;
      s.st.className = `chat-shell-st ${w.cls}`;
      s.st.replaceChildren();
      if (w.cls === "run") s.st.append(el("span", "chat-shell-spin"));
      s.st.append(w.word + (ms ? ` · ${took(ms)}` : ""));
      s.acts.replaceChildren(...this.actions(it, state, code));
    }
    // Output: the live text while it runs, the kept tail once it ended.
    const text = state === "run" ? (l?.out ?? "") : it.state !== "run" ? it.out : (l?.out ?? "");
    const shown = text.length > LIVE_DRAW ? text.slice(-LIVE_DRAW) : text;
    const cut = it.state !== "run" ? it.more : 0;
    const outSig = `${shown.length}:${shown.slice(-64)}`;
    if (outSig !== s.outSig) {
      s.outSig = outSig;
      const atEnd = s.out.scrollTop + s.out.clientHeight >= s.out.scrollHeight - 4;
      drawOutput(s.out, shown);
      if (atEnd) s.out.scrollTop = s.out.scrollHeight;
    }
    // Only while the relay still has it running: a run that came back
    // finished has its own end and output.
    const wait = !!l?.gone && it.state === "run";
    s.more.hidden = !cut && !(text.length > shown.length) && !wait;
    s.more.textContent = wait
      ? "It was running when the app quit, so its end and output were not kept: open the shell to see them."
      : cut
        ? `${cut.toLocaleString()} earlier line${cut === 1 ? "" : "s"} not kept`
        : "Earlier output not shown";
  }

  private actions(it: Shell, state: string, code: number | null): HTMLElement[] {
    // The one that matters most has its word; the rest are glyphs, named
    // on hover and to a screen reader, so the command keeps the room.
    const btn = (label: string, d: string, title: string, go: () => void, cls = "") => {
      const b = el("button", `chat-shell-btn${cls ? ` ${cls}` : ""}`);
      b.type = "button";
      b.title = title;
      b.append(glyph(d, d === GLYPH.run || d === GLYPH.stop));
      if (cls === "primary") b.append(document.createTextNode(label));
      else {
        b.classList.add("icon");
        b.setAttribute("aria-label", label);
      }
      b.addEventListener("click", go);
      return b;
    };
    const open = btn("Open the shell", GLYPH.shell, "Open the chat's shell below the chat, with the keys", () => this.host.openShell());
    if (state === "run") {
      return [
        btn("Stop", GLYPH.stop, "Stop it (Ctrl-C in the shell)", () => {
          void invoke("chat_shell_stop", { surfaceId: this.host.surface() }).catch((e) => this.host.note(String(e)));
        }, "primary"),
        open,
      ];
    }
    const out = it.state !== "run" ? it.out : (this.live.get(it.id)?.out ?? "");
    const more = it.state !== "run" ? it.more : 0;
    return [
      btn("Send to Claude", GLYPH.send, "Put the command and its output in the message box, for Claude", () => this.host.draft(sendText(it.cmd, state, code, out, more)), "primary"),
      btn("Copy the output", "M4 4h6v6H4zM2 8V2h6", "Copy the output", () => {
        void navigator.clipboard.writeText(plainOutput(out)).then(
          () => this.host.note("Copied"),
          () => this.host.note("Copy failed"),
        );
      }),
      btn("Run it again", GLYPH.again, "Run it again", () => void this.run(it.cmd)),
      open,
    ];
  }

  // ---- Run on Claude's suggestions ----

  /** Find the commands in a finished reply and give them Run. Words not
   *  known yet are asked of the app, then the reply is looked at again. */
  mark(root: HTMLElement): void {
    const boxes = [...root.querySelectorAll<HTMLElement>(".chat-code-box:not([data-run])")];
    const codes = [...root.querySelectorAll<HTMLElement>("code:not([data-run])")].filter((c) => !c.closest(".chat-code-box, .chat-shell, a, .chat-shell-out"));
    if (!boxes.length && !codes.length) return;
    const texts = [...boxes.map((b) => b.querySelector("pre")?.textContent ?? ""), ...codes.map((c) => (c.textContent ?? "").replace(/^\$\s+/, ""))];
    const ask = wordsToAsk(texts).filter((w) => !known.has(w) && !asking.has(w));
    const is = (w: string) => known.get(w);
    let waiting = false;
    for (const b of boxes) {
      const r = fenceCommand(b.querySelector("pre")?.textContent ?? "", b.dataset.lang ?? "", is);
      if (r === undefined) {
        waiting = true;
        continue;
      }
      b.dataset.run = r ? "1" : "0";
      if (r) this.runRow(b, r);
    }
    for (const c of codes) {
      const r = inlineCommand(c.textContent ?? "", is);
      if (r === undefined) {
        waiting = true;
        continue;
      }
      c.dataset.run = r ? "1" : "0";
      if (r) this.inline(c, r);
    }
    if (ask.length) {
      for (const w of ask) asking.add(w);
      void invoke<boolean[]>("chat_shell_known", { names: ask }).then(
        (yes) => {
          ask.forEach((w, k) => {
            known.set(w, !!yes[k]);
            asking.delete(w);
          });
          if (root.isConnected) this.mark(root);
        },
        () => {
          for (const w of ask) {
            known.set(w, false);
            asking.delete(w);
          }
        },
      );
    } else if (waiting && asking.size) {
      // Another reply asked these words already: look again after it.
      window.setTimeout(() => root.isConnected && this.mark(root), 400);
    }
  }

  /** Under a code block that is a command: Run, and Edit (into the composer first). */
  private runRow(box: HTMLElement, cmd: string): void {
    const row = el("div", "chat-code-run");
    const run = el("button", "chat-shell-btn primary");
    run.type = "button";
    run.append(glyph(GLYPH.run, true), document.createTextNode("Run"));
    run.title = `Run in the chat's shell:\n${cmd}`;
    run.addEventListener("click", () => void this.run(cmd));
    const edit = el("button", "chat-shell-btn");
    edit.type = "button";
    edit.append(glyph(GLYPH.edit), document.createTextNode("Edit first"));
    edit.title = "Put it in the message box in command mode, to change it before it runs";
    edit.addEventListener("click", () => this.host.edit(cmd));
    row.append(run, edit);
    const lines = cmd.split("\n").length;
    if (lines > 1) row.append(el("span", "chat-code-run-n", `runs ${lines} lines as one script`));
    box.append(row);
  }

  /** Inline code that is a command: a press opens Run, Edit first, Copy. */
  private inline(code: HTMLElement, cmd: string): void {
    code.classList.add("chat-cmd");
    code.dataset.cmd = cmd;
    code.tabIndex = 0;
    code.setAttribute("role", "button");
    code.setAttribute("aria-haspopup", "menu");
    code.title = `${cmd}\nClick to run it in the chat's shell`;
    code.addEventListener("click", (e) => {
      e.preventDefault();
      this.openMenu(code, cmd);
    });
    code.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        this.openMenu(code, cmd);
      }
    });
  }

  private openMenu(at: HTMLElement, cmd: string): void {
    this.closeMenu();
    const m = el("div", "chat-cmd-menu");
    m.setAttribute("role", "menu");
    const head = el("code", "chat-cmd-menu-cmd", cmd);
    const item = (label: string, d: string, go: () => void) => {
      const b = el("button", "chat-cmd-menu-it");
      b.type = "button";
      b.setAttribute("role", "menuitem");
      b.append(glyph(d, d === GLYPH.run), document.createTextNode(label));
      b.addEventListener("click", () => {
        this.closeMenu();
        go();
      });
      return b;
    };
    m.append(
      head,
      item("Run in the chat's shell", GLYPH.run, () => void this.run(cmd)),
      item("Edit first", GLYPH.edit, () => this.host.edit(cmd)),
      item("Copy", "M4 4h6v6H4zM2 8V2h6", () => void navigator.clipboard.writeText(cmd).then(() => this.host.note("Copied"), () => this.host.note("Copy failed"))),
    );
    m.addEventListener("keydown", (e) => {
      const its = [...m.querySelectorAll<HTMLButtonElement>(".chat-cmd-menu-it")];
      const k = its.indexOf(document.activeElement as HTMLButtonElement);
      if (e.key === "Escape") {
        e.preventDefault();
        this.closeMenu();
        at.focus();
      } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        its[(k + (e.key === "ArrowDown" ? 1 : its.length - 1)) % its.length]?.focus();
      }
    });
    // A press keeps focus where it is: WebKit does not focus a pressed
    // button, so focus would leave the menu for nothing, its focusout would
    // close it, and the click would land on nothing.
    m.addEventListener("mousedown", (e) => e.preventDefault());
    m.addEventListener("focusout", (e) => {
      if (!m.contains(e.relatedTarget as Node)) this.closeMenu();
    });
    this.root.append(m);
    // Fixed to the window: under the code, or above it near the bottom.
    const r = at.getBoundingClientRect();
    const left = Math.max(8, Math.min(r.left, window.innerWidth - m.offsetWidth - 8));
    const below = r.bottom + 4;
    const top = below + m.offsetHeight > window.innerHeight - 8 ? r.top - m.offsetHeight - 4 : below;
    m.style.left = `${left}px`;
    m.style.top = `${Math.max(8, top)}px`;
    this.menu = m;
    m.querySelector<HTMLButtonElement>(".chat-cmd-menu-it")?.focus();
  }

  closeMenu(): void {
    // Taken first: removing it moves focus, whose focusout closes it again.
    const m = this.menu;
    this.menu = null;
    if (m?.isConnected) m.remove();
  }
}
