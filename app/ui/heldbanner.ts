// Over Claude's prompt in a native pane, while bash-guard holds a command it
// refused there (held_app.rs, ADRs 0094-0097): the command, why, and what you
// can do. It starts as a one-line strip on the prompt's rule (a flag, the
// command, Run, and a chevron), so the transcript above stays readable; the
// chevron opens the whole card upward, and Esc or an answer folds it. A one-line git block can run in the chat (typed as `!cmd`, so its
// output joins the conversation) or in the ⌘J shell, in the folder it was
// refused in; a force push can also be allowed for its branch, and a PR merge
// for its PR, for the rest of the session. An approval is copy only. Every
// other block, and any command of more than one line
// or with a control character, is copy only. The command shown and run is
// always the record's, read again from the app before anything is typed.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { onShown } from "./seen";

export type Held = {
  pane: string;
  reason: string;
  kind: "run" | "copy";
  command: string;
  /** The folder Claude ran it in (the hook's cwd). */
  cwd: string;
  truncated: boolean;
  branch: string | null;
  at: number;
  run: boolean;
  chat: boolean;
  /** What "Run and allow" would allow: a branch, or a PR (owner/repo#n or
   *  owner/repo:branch); allowKind says which. */
  allow: string | null;
  allowKind?: "push" | "merge" | null;
  pr?: string | null;
  lines: number;
  idle: boolean;
  /** What the command would have done, when bash-guard measured it before
   *  refusing (guard_measure.sh); null or absent otherwise. */
  effect?: Effect | null;
};

/** A held command's measured effect: "discard uncommitted changes in 3
 *  files", up to ten of the files or commits it names, how many more there
 *  are, and what can be got back. */
export type Effect = {
  summary: string;
  lines: string[];
  more: number;
  note: string;
};

/** The effect's summary as a sentence. bash-guard writes it as a verb
 *  phrase ("discard ..."), or, when it refused several commands, names the
 *  one it measured first ("git reset --hard: discard ..."). */
export function effectLine(e: Effect): string {
  return /^git\s/.test(e.summary) ? e.summary : `Would ${e.summary}`;
}

/** How the pane runs a command. `chat` types `!cmd` into Claude's empty
 *  prompt and says whether it could; `shell` runs it in the ⌘J shell. */
export type HeldActions = {
  /** Claude's prompt is on screen and empty (says why not). */
  ready: () => boolean;
  chat: (cmd: string) => boolean;
  shell: (cmd: string) => Promise<boolean>;
  copy: (cmd: string) => void;
  say: (text: string) => void;
  /** What its button calls that shell; a phone has no ⌘J. */
  shellName?: string;
};

/** "run" is the Dock's: in the chat when the command can go there, else
 *  in the ⌘J shell. */
export type HeldAct = "run" | "chat" | "shell" | "copy" | "dismiss" | "allow";

/** A held merge's PR as the banner names it: "#12" for owner/repo#12, the
 *  branch for owner/repo:branch. */
export function prLabel(pr: string): string {
  const n = /#(\d+)$/.exec(pr);
  if (n) return `#${n[1]}`;
  const b = pr.indexOf(":");
  return b >= 0 ? `on ${pr.slice(b + 1)}` : pr;
}

const FLAG = '<path d="M3.5 14.5V1.5"/><path d="M3.5 2.5h9l-2.6 3 2.6 3h-9"/>';

/** A small signal flag on its staff: held, waiting on you. */
function flag(cls: string): SVGSVGElement {
  const icon = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  icon.setAttribute("viewBox", "0 0 16 16");
  icon.setAttribute("width", "14");
  icon.setAttribute("height", "14");
  icon.setAttribute("aria-hidden", "true");
  icon.classList.add("ph-icon", cls);
  icon.innerHTML = FLAG;
  return icon;
}

/** Lines shown before the command folds. */
const FOLD = 3;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** Why a held command can only be copied. */
function copyWhy(h: Held): string {
  if (h.kind !== "run") return "This kind is copy only: paste it yourself if you mean it";
  if (h.truncated) return "Only the start of a longer command was kept: copy it";
  return "It has more than one line or a control character: copy it";
}

/** `s` as one single-quoted shell word. */
function shq(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

export class HeldBanner {
  el = el("div", "pane-held");
  /** Told when a record comes or goes, so the pane can place the banner. */
  onChange: () => void = () => {};
  private surface = "";
  private held: Held | null = null;
  private poller = 0;
  private gen = 0;
  private open = false;
  /** The whole card is open (the chevron); folded, it is the strip. */
  private expanded = false;
  private busy = false;
  /** A new hold arrived since the last draw: its flag goes up once. */
  private hoist = false;
  /** The strip: flag, command, its one action, the chevron. */
  private strip = el("div", "ph-strip");
  private stripCmd = el("span", "ph-strip-cmd");
  private stripAct = el("button", "ph-btn main ph-strip-act");
  private chev = el("button", "ph-chev");
  private why = el("span", "ph-why");
  private where = el("div", "ph-where");
  private cmd = el("pre", "ph-cmd");
  private more = el("button", "ph-more");
  /** What the command would have done: the summary, its files or commits
   *  (folded with the command), and the note. */
  private eff = el("div", "ph-eff");
  private effSum = el("div", "ph-eff-sum");
  private effLines = el("pre", "ph-eff-lines");
  private effNote = el("div", "ph-eff-note");
  private buttons = el("div", "ph-btns");

  constructor(private act: HeldActions) {
    const look = () => {
      clearTimeout(this.poller);
      if (this.surface) void this.poll();
    };
    onShown(look);
    void listen("hub:panes", look);
    this.el.hidden = true;
    this.el.setAttribute("role", "alertdialog");
    this.el.setAttribute("aria-label", "bash-guard held a command");
    const head = el("div", "ph-head");
    const icon = flag("ph-flag");
    const title = el("span", "ph-title", "bash-guard held a command");
    const close = el("button", "ph-close");
    close.type = "button";
    close.setAttribute("aria-label", "Dismiss: Claude goes on without it");
    close.title = "Dismiss: Claude goes on without it";
    close.innerHTML = '<svg viewBox="0 0 10 10" width="9" height="9" aria-hidden="true"><path d="M1 1l8 8M9 1l-8 8" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/></svg>';
    close.addEventListener("click", () => void this.answer("dismiss"));
    head.append(icon, title, this.why, close);
    this.more.type = "button";
    this.more.addEventListener("click", () => {
      this.open = !this.open;
      this.draw();
    });
    this.eff.append(this.effSum, this.effLines, this.effNote);
    // The strip, and the chevron that opens (and folds) the card above it.
    this.stripAct.type = "button";
    this.stripAct.addEventListener("click", () => {
      const h = this.held;
      if (h) void this.answer(h.run ? "run" : "copy");
    });
    this.chev.type = "button";
    this.chev.innerHTML = '<svg viewBox="0 0 10 10" width="10" height="10" aria-hidden="true"><path d="M2.5 6.5 5 4l2.5 2.5" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/></svg>';
    this.chev.addEventListener("click", () => this.setExpanded(!this.expanded));
    this.strip.append(flag("ph-flag"), this.stripCmd, this.stripAct);
    this.el.append(head, this.where, this.cmd, this.eff, this.more, this.buttons, this.strip, this.chev);
    // Esc folds an open card back to the strip, focus kept on the chevron.
    this.el.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !this.expanded) return;
      e.preventDefault();
      e.stopPropagation();
      this.setExpanded(false);
      this.chev.focus();
    });
    // Its clicks are its own, never tmux's.
    this.el.addEventListener("mousedown", (e) => e.stopPropagation(), true);
  }

  /** The card is folded to its strip (native.ts places the two apart). */
  get folded(): boolean {
    return !this.expanded;
  }

  private setExpanded(on: boolean): void {
    if (on === this.expanded) return;
    this.expanded = on;
    this.draw();
    this.onChange();
  }

  /** The record on show, if any. */
  get current(): Held | null {
    return this.held;
  }

  /** Watch `surface` ("" stops). */
  watch(surface: string): void {
    if (surface === this.surface) return;
    this.surface = surface;
    this.gen++;
    this.held = null;
    this.open = false;
    this.expanded = false;
    this.draw();
    clearTimeout(this.poller);
    if (surface) void this.poll();
  }

  /** Its pane came on screen: read the record now. */
  look(): void {
    clearTimeout(this.poller);
    if (this.surface) void this.poll();
  }

  /** Read the record now (after a block the Dock pointed at, say). */
  async refresh(): Promise<Held | null> {
    const got = await invoke<Held | null>("pane_held", { surface: this.surface }).catch(() => undefined);
    if (got !== undefined) this.take(got);
    return this.held;
  }

  private async poll(): Promise<void> {
    const gen = this.gen;
    // Only a pane on screen polls; one kept off screen reads its record when
    // it shows again, or when the Dock answers for it (refresh).
    const seen = this.el.isConnected && !document.hidden && (this.el.parentElement?.getClientRects().length ?? 0) > 0;
    const got = seen ? await invoke<Held | null>("pane_held", { surface: this.surface }).catch(() => undefined) : undefined;
    if (gen !== this.gen) return;
    if (got !== undefined) this.take(got);
    clearTimeout(this.poller);
    // Told, not polled: the hub says when a held record changes (hub:panes),
    // and the window or the pane coming back on screen reads it again
    // (native.ts calls look). An off-screen pane arms nothing.
    this.poller = 0;
  }

  private take(got: Held | null): void {
    const was = JSON.stringify(this.held);
    // A new hold starts folded, and its flag is hoisted.
    if (got?.at !== this.held?.at) {
      this.open = false;
      this.expanded = false;
      this.hoist = !!got;
    }
    this.held = got;
    if (JSON.stringify(got) !== was) this.draw();
  }

  /** Answer the record on show: run it, copy it, dismiss it, or run it and
   *  allow its branch. The record is read again first, so what runs is what
   *  bash-guard held, and a newer block is never answered by an old click. */
  async answer(what: HeldAct, seenAt?: number): Promise<boolean> {
    // Taken before the first await: a double click, or the banner and the
    // Dock at once, must not type the command twice.
    if (this.busy) return false;
    this.busy = true;
    try {
      const shown = this.held;
      const h = await this.refresh();
      // bash-guard's clock has whole seconds, so two blocks can share a time:
      // the command must be the one shown too.
      // From the Dock, the card's record time is what was seen: the banner's
      // own copy may be stale (a pane off screen does not poll).
      const stale = seenAt !== undefined ? seenAt !== h?.at : !!shown && (shown.at !== h?.at || shown.command !== h?.command);
      if (!h || stale) {
        this.act.say(h ? "A newer command was held: look again" : "Nothing is held here now");
        return false;
      }
      if (what === "run") what = h.chat ? "chat" : "shell";
      switch (what) {
        case "copy":
          this.act.copy(h.command);
          return true;
        case "dismiss":
          return await this.done(h, "dismiss");
        case "chat":
          if (!h.chat) return this.no(copyWhy(h));
          if (!h.idle) return this.no("Claude is still working: run it once its turn ends");
          if (!this.act.chat(h.command)) return false;
          return await this.done(h, "ran");
        case "allow":
          if (!h.allow || !h.chat) return this.no("This one can't be allowed for the session");
          if (!h.idle) return this.no("Claude is still working: run it once its turn ends");
          // The push first: nothing is recorded unless it was typed. A `!`
          // line runs in bash mode, which no hook sees, so this push does
          // not wait on the allow; the allow is for the next one.
          if (!this.act.chat(h.command)) return false;
          if (!(await this.done(h, "allow"))) {
            this.act.say(`Ran it, but couldn't allow ${h.allow} for the session`);
            return false;
          }
          return true;
        case "shell":
          if (!h.run) return this.no(copyWhy(h));
          // The shell keeps its own folder: the command runs in the one
          // Claude was refused in.
          if (!(await this.act.shell(h.cwd ? `cd -- ${shq(h.cwd)} && ${h.command}` : h.command))) return false;
          return await this.done(h, "ran");
      }
    } finally {
      this.busy = false;
    }
  }

  private no(why: string): boolean {
    this.act.say(why);
    return false;
  }

  private async done(h: Held, what: "ran" | "dismiss" | "allow"): Promise<boolean> {
    const ok = await invoke<boolean>("held_act", { surface: this.surface, at: h.at, act: what }).then(
      () => true,
      (err) => {
        this.act.say(`Couldn't: ${err}`);
        return false;
      },
    );
    await this.refresh();
    return ok;
  }

  private button(label: string, title: string, what: HeldAct, opts: { main?: boolean; off?: string } = {}): HTMLButtonElement {
    const b = el("button", opts.main ? "ph-btn main" : "ph-btn", label);
    b.type = "button";
    b.title = opts.off ?? title;
    if (opts.off) b.setAttribute("aria-disabled", "true");
    b.addEventListener("click", () => void this.answer(what));
    return b;
  }

  private draw(): void {
    const h = this.held;
    const was = !this.el.hidden;
    if (!h) {
      this.el.hidden = true;
      if (was) this.onChange();
      return;
    }
    this.el.hidden = false;
    this.el.dataset.kind = h.kind;
    this.el.dataset.fold = this.expanded ? "open" : "strip";
    if (this.hoist) {
      this.hoist = false;
      this.el.classList.remove("hoist");
      void this.el.offsetWidth;
      this.el.classList.add("hoist");
    }
    const first = h.command.split("\n")[0];
    this.stripCmd.textContent = h.lines > 1 ? `${first} …` : first;
    this.stripCmd.title = h.command;
    this.strip.setAttribute("aria-label", `bash-guard held: ${first}. ${h.reason}`);
    const busyChat = h.run && h.chat && !h.idle;
    this.stripAct.textContent = h.run ? "Run" : "Copy";
    this.stripAct.title = !h.run ? `Copy the command: ${copyWhy(h).toLowerCase()}`
      : busyChat ? "Claude is still working: this runs once its turn ends"
        : h.chat ? "Run it in the chat as a ! command: it runs as you, and its output joins the conversation"
          : `Run it in the ${this.act.shellName ? "shell under Claude" : "⌘J shell"}, in the folder Claude ran it in`;
    if (busyChat) this.stripAct.setAttribute("aria-disabled", "true");
    else this.stripAct.removeAttribute("aria-disabled");
    this.chev.setAttribute("aria-expanded", String(this.expanded));
    const chevSays = this.expanded ? "Fold to one line (Esc)" : "Show why, where, and every choice";
    this.chev.title = chevSays;
    this.chev.setAttribute("aria-label", chevSays);
    this.why.textContent = h.reason;
    this.why.title = h.reason;
    this.where.textContent = h.cwd ? `in ${h.cwd}` : "";
    this.where.hidden = !h.cwd;
    const long = h.lines > FOLD;
    this.cmd.textContent = long && !this.open ? h.command.split("\n").slice(0, FOLD).join("\n") + "\n…" : h.command;
    this.cmd.title = h.truncated ? "Only the start of a longer command was kept: it can be copied, not run" : "";
    // What it would have done, under the command: its files fold with it.
    const e = h.effect ?? null;
    const effLong = !!e && (e.lines.length > FOLD || e.more > 0);
    this.eff.hidden = !e;
    if (e) {
      this.effSum.textContent = effectLine(e);
      const shown = this.open ? e.lines : e.lines.slice(0, FOLD);
      const rest = e.lines.length - shown.length + e.more;
      this.effLines.textContent = [...shown, ...(rest > 0 ? [`+ ${rest} more`] : [])].join("\n");
      this.effLines.hidden = e.lines.length === 0;
      this.effNote.textContent = e.note;
      this.effNote.hidden = !e.note;
    }
    this.more.hidden = !long && !effLong;
    this.more.textContent = this.open ? "Fold" : long ? `Show all ${h.lines} lines` : "Show all";
    const busy = h.idle ? undefined : "Claude is still working: this runs once its turn ends";
    const btns: HTMLElement[] = [];
    if (h.run && h.chat) {
      btns.push(this.button("Run in chat", "Type it into Claude's prompt as a ! command: it runs as you, and its output joins the conversation", "chat", { main: true, off: busy }));
    }
    if (h.allow) {
      btns.push(h.allowKind === "merge"
        ? this.button(`Run and allow PR ${prLabel(h.allow)} this session`, `Run it in the chat, and let gh pr merge of ${h.allow} through for the rest of this Claude session`, "allow", { off: busy })
        : this.button(`Run and allow ${h.allow} this session`, `Run it in the chat, and let a leased force push to ${h.allow} through for the rest of this Claude session`, "allow", { off: busy }));
    }
    if (h.run) {
      btns.push(this.button(`Run in ${this.act.shellName ?? "⌘J"}`, "Run it in the companion shell, in the folder above: its output stays out of the conversation", "shell"));
    }
    btns.push(this.button("Copy", h.run ? "Copy the command" : `Copy the command: ${copyWhy(h).toLowerCase()}`, "copy", { main: !h.run }));
    // A greyed button says why in words beside it, not only in its tooltip.
    if (busy && h.run && (h.chat || h.allow)) {
      btns.push(el("span", "ph-wait", "Runs in chat once Claude's turn ends"));
    }
    this.buttons.replaceChildren(...btns);
    if (!was) this.onChange();
  }
}
