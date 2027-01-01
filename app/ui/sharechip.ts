// The host's share controls on a native pane (plan share-session): a Share
// chip in the pane's top-right while it is shared (the pane's ⋯ menu starts
// a share, through openShare), its popover (tunnel status, both links,
// guests with Kick, New links, Stop sharing), a banner in the pane for each
// join request, and, while the pane is shared, an amber ring and a LIVE
// pill. All of it draws from share_app.rs's ShareView (share_model.ts).
//
// None of it takes the keyboard (lesson L12): every control is out of the
// tab order and keeps its mousedown from moving focus, so keys typed with
// the popover open still go to the terminal, Escape and ⌘-digits included.
// Clicks are its own, never tmux's. Opened from a menu (openShare) is the
// exception: the person left the terminal for it, so the popover takes the
// focus, Tab walks it, and Escape closes it and gives the focus back.
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import "./share.css";
import { everyShown, onShown } from "./seen";
import { canRestart, chipCount, deliveryNote, doneText, firstLine, heldText, recent, RESTART_ASK, turnText, waiting } from "./share_model";
import { bannerKnock, chip, knockText, levelText, normalize, OFF, ordered, pill, sharedHere, stale, statusLine, type ShareView, extrasSwitch } from "./share_model";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls: string, text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** What a popover button is, across redraws. */
const keyOf = (b: HTMLElement): string => b.dataset.k ?? `${b.classList[0]} ${b.getAttribute("aria-label") ?? b.title}`;

/** A control that never takes focus from the terminal. */
function button(cls: string, text: string, title: string, on: () => void): HTMLButtonElement {
  const b = el("button", cls, text);
  b.type = "button";
  b.tabIndex = -1;
  b.title = title;
  b.addEventListener("mousedown", (e) => e.preventDefault());
  b.addEventListener("click", (e) => {
    e.stopPropagation();
    on();
  });
  return b;
}

// One view for every pane: the share is app-wide (one at a time).
let view: ShareView = OFF;
/** When `view.expiresInS` was right. */
let viewAt = 0;
const panes = new Set<ShareChip>();
let listening = false;

function take(v: unknown): void {
  view = normalize(v as Partial<ShareView>);
  viewAt = Date.now();
  for (const p of panes) p.draw();
}

function listenOnce(): void {
  if (listening) return;
  listening = true;
  void listen<ShareView>("share:state", (e) => take(e.payload));
  const ask = () => void invoke<ShareView>("share_state").then(take, () => {});
  ask();
  // A state sent while the window was hidden arrives late, its time left out of date.
  onShown(ask);
}

const PERSON = '<svg viewBox="0 0 12 12" width="11" height="11" aria-hidden="true"><circle cx="6" cy="4" r="2.2"/><path d="M1.8 11c.4-2.4 2.1-3.6 4.2-3.6s3.8 1.2 4.2 3.6"/></svg>';

/** What sharing a chat pane gives its guests (plan chat-share). */
const CHAT_SHARE = "Guests open a link in their browser and see this chat live. Anyone with the read-write link can act in it as you: send, stop, answer permission cards and revert turns, so every join needs your Allow. Cloudflare carries the traffic.";

/** The share controls on the page for `surface`, or null. A chat with its
 *  terminal beside it has two; the chat's own is the one that shows. */
function shownFor(surface: string): ShareChip | null {
  return [...panes].find((p) => p.shows(surface)) ?? null;
}

/** What a menu's Share item says for `surface`, or null where the pane has
 *  no share controls (a pane drawn as plain text). */
export function shareItem(surface: string): { label: string; title: string; disabled: boolean } | null {
  if (!shownFor(surface)) return null;
  const c = chip(view, surface);
  return { label: sharedHere(view, surface) ? "Sharing this pane…" : "Share this pane…", title: c.title, disabled: c.disabled };
}

/** Open `surface`'s share popover, with the keyboard in it. `from` finds
 *  the control that opened it: the popover hangs under it, and Escape goes back. */
export function openShare(surface: string, from?: () => HTMLElement | null): void {
  shownFor(surface)?.show(from ?? null);
}

export class ShareChip {
  /** The chip, the LIVE pill, the popover and the join banner: the pane appends these. */
  readonly chip: HTMLButtonElement;
  readonly pill = el("span", "share-pill");
  /** The pill and chip, side by side in the pane's top-right. */
  readonly bar = el("div", "share-bar");
  readonly pop = el("div", "share-pop");
  readonly banner = el("div", "share-knock");
  private chipText = el("span", "share-chip-text", "Share");
  /** How many guest prompts wait to reach this pane. */
  private chipCount = el("span", "share-chip-count");
  private surface = "";
  /** Set while the pane is a chat: its share says what a chat guest can do. */
  private isChat = false;
  private open = false;
  private busy = false;
  /** Opened from a menu: the popover has the keyboard. */
  private keys = false;
  private back: (() => HTMLElement | null) | null = null;
  /** The button the keyboard was on, while a redraw has it off or gone. */
  private want = "";
  private note = "";
  /** The host pressed "Restart with a channel": the ask is showing. */
  private asking = false;
  /** The knock the banner was drawn for: an answer goes to it alone. */
  private knockId = -1;
  private stopTick: (() => void) | null = null;

  constructor(private pane: HTMLElement) {
    this.chip = button("share-chip", "", "", () => this.toggle());
    this.chip.insertAdjacentHTML("afterbegin", PERSON);
    this.chip.append(this.chipText, this.chipCount);
    this.bar.append(this.pill, this.chip);
    this.pill.hidden = true;
    this.pop.hidden = true;
    this.banner.hidden = true;
    this.pop.tabIndex = -1;
    this.pop.setAttribute("role", "dialog");
    this.pop.setAttribute("aria-label", "Share this pane");
    this.banner.setAttribute("role", "alert");
    for (const x of [this.bar, this.pop, this.banner]) {
      // Its clicks are its own, never tmux's, and never move focus.
      x.addEventListener("mousedown", (e) => {
        e.stopPropagation();
        e.preventDefault();
      }, true);
    }
    this.pop.addEventListener("keydown", (e) => {
      // Plain keys stay here; the app's own ⌘ shortcuts pass.
      if (!e.metaKey) e.stopPropagation();
      if (e.key === "Tab") {
        // Tab walks the popover round, so Escape stays in reach.
        const all = [...this.pop.querySelectorAll<HTMLButtonElement>("button:not(:disabled)")];
        const at = all.indexOf(document.activeElement as HTMLButtonElement);
        e.preventDefault();
        all[e.shiftKey ? (at <= 0 ? all.length : at) - 1 : (at + 1) % all.length]?.focus();
        return;
      }
      if (e.key !== "Escape") return;
      e.preventDefault();
      this.leave();
    });
    // A click anywhere else closes the popover (keys never do: they are the terminal's).
    document.addEventListener("mousedown", (e) => {
      if (this.open && e.target instanceof Node && !this.parts.some((p) => p.contains(e.target as Node))) this.close();
    }, true);
    panes.add(this);
    listenOnce();
  }

  /** The elements the pane appends, and its overlay hit-test checks. */
  get parts(): HTMLElement[] {
    return [this.bar, this.pop, this.banner];
  }

  /** The pane is a chat (a handover to its terminal is given), or not
   *  (null). A chat is shared as a chat (plan chat-share). */
  chat(handover: (() => void) | null): void {
    this.isChat = handover !== null;
    this.drawPop();
  }

  /** Watch `surface` ("" for none). */
  watch(surface: string): void {
    if (surface === this.surface) return;
    this.surface = surface;
    this.note = "";
    this.close();
    this.draw();
  }

  /** Whether these are the controls on the page for `surface`. */
  shows(surface: string): boolean {
    return !!surface && this.surface === surface && this.pane.getClientRects().length > 0 && !this.pane.closest(".term-slot.chat > .chat-side");
  }

  /** Open the popover, from a menu or a header's button. */
  show(back: (() => HTMLElement | null) | null): void {
    this.keys = true;
    // Asked again on closing: a toolbar can have drawn a new button since.
    this.back = back;
    const from = back?.() ?? null;
    const edge = from ? this.pane.getBoundingClientRect().right - from.getBoundingClientRect().right : 0;
    this.pop.style.right = edge > 12 ? `${edge}px` : "";
    if (!this.open) this.toggle();
    else this.drawPop();
    this.pop.querySelector<HTMLElement>("button:not(.sp-x):not(:disabled)")?.focus();
  }

  /** Close, and put the focus back where it came from. */
  private leave(): void {
    const had = this.pop.contains(document.activeElement);
    this.close();
    if (had) this.back?.()?.focus();
  }

  private toggle(): void {
    if (this.open) return this.close();
    this.open = true;
    this.note = "";
    // The countdown moves while the popover is open.
    this.stopTick = everyShown(() => {
      const was = statusLine(view, this.surface);
      // By the clock: no tick is counted while the window is hidden.
      const gone = Math.floor((Date.now() - viewAt) / 1000);
      viewAt += gone * 1000;
      if (view.status === "live") view = { ...view, expiresInS: Math.max(0, view.expiresInS - gone) };
      // The words change once a minute.
      if (statusLine(view, this.surface) !== was) this.drawPop();
    }, 1000);
    this.draw();
  }

  private close(): void {
    this.open = false;
    this.keys = false;
    this.pop.style.right = "";
    this.stopTick?.();
    this.stopTick = null;
    this.draw();
  }

  private async run(what: () => Promise<unknown>, done?: string): Promise<void> {
    if (this.busy) return;
    this.busy = true;
    this.drawPop();
    try {
      const got = await what();
      if (got && typeof got === "object" && "status" in got) take(got);
      this.note = done ?? "";
    } catch (e) {
      this.note = String(e);
    } finally {
      this.busy = false;
      this.draw();
    }
  }

  private start(): void {
    void this.run(() => invoke<ShareView>("share_start", { surfaceId: this.surface }));
  }

  private copy(text: string, what: string): void {
    void this.run(() => invoke("copy_text", { text }), `Copied the ${what} link`);
  }

  private answer(allow: boolean): void {
    const id = this.knockId;
    // Drawn for a request that has since gone (answered from a banner,
    // timed out, the guest left): the click reaches nobody.
    if (id < 0 || stale(view, id)) return this.draw();
    this.knockId = -1;
    this.banner.hidden = true;
    void invoke("share_answer", { id, allow }).catch(() => {});
  }

  draw(): void {
    const s = this.surface;
    const here = sharedHere(view, s);
    this.pane.classList.toggle("share-live", here);
    const c = chip(view, s);
    this.bar.hidden = !here;
    this.pop.classList.toggle("alone", !here);
    this.chipText.textContent = c.text;
    const n = chipCount(view, s);
    this.chipCount.hidden = !n;
    this.chipCount.textContent = String(n);
    this.chipCount.title = n ? `${n} guest prompt${n === 1 ? "" : "s"} waiting` : "";
    this.chip.title = c.title;
    this.chip.disabled = c.disabled;
    this.chip.classList.toggle("on", here);
    this.chip.setAttribute("aria-expanded", String(this.open));
    const p = pill(view, s);
    this.pill.hidden = !p;
    this.pill.textContent = p;
    this.pill.title = here ? `${view.guests.length} guest${view.guests.length === 1 ? "" : "s"} connected` : "";
    this.drawBanner();
    this.drawPop();
  }

  private drawBanner(): void {
    const k = bannerKnock(view, this.surface);
    if (!k) {
      this.knockId = -1;
      this.banner.hidden = true;
      return;
    }
    if (k.id === this.knockId && !this.banner.hidden) return;
    this.knockId = k.id;
    this.banner.replaceChildren();
    const text = el("div", "sk-text");
    text.append(el("strong", "", knockText(k)), el("span", "sk-why", "The name is what they typed. Only allow someone you expect."));
    const more = view.knocks.length - 1;
    if (more > 0) text.append(el("span", "sk-more", `${more} more waiting`));
    const btns = el("div", "sk-btns");
    btns.append(
      button("sk-deny", "Deny", "Turn them away", () => this.answer(false)),
      button("sk-allow", "Allow", k.level === "read-write" ? "Let them in: they can type in this pane" : "Let them in to watch", () => this.answer(true)),
    );
    this.banner.dataset.level = k.level;
    this.banner.append(text, btns);
    this.banner.hidden = false;
  }

  private drawPop(): void {
    this.pop.hidden = !this.open || !this.surface;
    if (this.pop.hidden) return;
    // Drawn again while it is open: the focus stays on the same button, known by
    // what it acts on and never by its place (a guest who left would hand it
    // the next guest's Kick). Off or gone, the popover itself holds it.
    const on = document.activeElement;
    const was = on === this.pop ? this.want : on instanceof HTMLButtonElement && this.pop.contains(on) ? keyOf(on) : null;
    this.fillPop();
    if (!this.keys) return;
    const all = [...this.pop.querySelectorAll("button")];
    for (const b of all) b.tabIndex = 0;
    if (was === null) return;
    this.want = was;
    (all.find((b) => !b.disabled && keyOf(b) === was) ?? this.pop).focus();
  }

  private fillPop(): void {
    const v = view;
    const s = this.surface;
    const here = sharedHere(v, s);
    this.pop.replaceChildren();
    const head = el("div", "sp-head");
    head.append(el("span", "sp-title", "Share this pane"), el("span", `sp-status sp-${here ? v.status : v.status === "error" ? "error" : "off"}`, statusLine(v, s)));
    const x = button("sp-x", "", "Close (Esc)", () => this.leave());
    x.setAttribute("aria-label", "Close");
    x.insertAdjacentHTML("afterbegin", '<svg viewBox="0 0 12 12" width="12" height="12" aria-hidden="true"><path d="M3 3l6 6M9 3 3 9"/></svg>');
    head.append(x);
    this.pop.append(head);
    if (!here) {
      const what = el("p", this.isChat ? "sp-say sp-chat" : "sp-say", this.isChat ? CHAT_SHARE : "Guests open a link in their browser and see this pane live. Anyone with the read-write link can type here, which means running commands as you, so every join needs your Allow. Cloudflare carries the traffic.");
      const go = button("sp-primary", this.busy ? "Starting…" : "Start sharing", "Start a share and its Cloudflare tunnel", () => this.start());
      go.disabled = this.busy || chip(v, s).disabled;
      this.pop.append(what, go);
    } else {
      if (v.status === "live") {
        const links = el("div", "sp-links");
        for (const [label, link, hint] of [
          ["Read-write", v.linkRw, "can type in this pane"],
          ["Read-only", v.linkRo, "can only watch"],
        ] as const) {
          const row = el("div", "sp-link");
          const name = el("span", "sp-link-name", label);
          name.title = hint;
          // Text, not a field: a field would take the keyboard. Copy copies it.
          const url = el("span", "sp-link-url", link.replace(/^https:\/\//, ""));
          url.title = link;
          row.append(name, url, button("sp-copy", "Copy", `Copy the ${label.toLowerCase()} link`, () => this.copy(link, label.toLowerCase())));
          links.append(row);
        }
        this.pop.append(links);
      }
      const list = el("div", "sp-guests");
      const gs = ordered(v.guests);
      list.append(el("div", "sp-sub", gs.length ? `Guests (${gs.length})` : "No guests yet"));
      for (const g of gs) {
        const row = el("div", "sp-guest");
        const dot = el("span", g.typing ? "sp-typing on" : "sp-typing");
        dot.title = g.typing ? "Typing" : "";
        const name = el("span", "sp-guest-name", g.name);
        name.title = "The name they typed";
        const kick = button("sp-kick", "Kick", `Disconnect ${g.name}`, () => void this.run(() => invoke("share_kick", { id: g.id })));
        kick.dataset.k = `kick:${g.id}`;
        row.append(dot, name, el("span", `sp-level sp-${g.level}`, levelText(g.level)), kick);
        list.append(row);
      }
      this.pop.append(list);
      // A chat's guests act in the chat itself: it has no prompt queue,
      // channel or turn for keys (plan chat-share).
      if (!this.isChat) {
        this.drawChannel();
        this.drawTurn();
        this.drawPrompts();
      }
      // The switch for the pages behind it (plan share-guest-pages).
      const sw = extrasSwitch(v, s);
      if (sw.show) {
        const row = el("div", "sp-switch");
        const toggle = button(`sp-toggle${sw.on ? " on" : ""}`, "", sw.title, () => void this.run(() => invoke<ShareView>("share_extras", { on: !sw.on })));
        toggle.setAttribute("role", "switch");
        toggle.setAttribute("aria-checked", String(sw.on));
        toggle.setAttribute("aria-label", sw.label);
        toggle.disabled = this.busy;
        const text = el("span", "sp-switch-text", sw.label);
        text.title = sw.title;
        row.append(toggle, text);
        this.pop.append(row);
      }
      const foot = el("div", "sp-foot");
      const fresh = button("sp-quiet", "New links", "Make new links: the old ones stop working, and guests already in stay", () => void this.run(() => invoke<ShareView>("share_new_links"), "New links made: the old ones no longer work"));
      fresh.disabled = this.busy || v.status !== "live";
      const stop = button("sp-stop", "Stop sharing", "Disconnect every guest and close the tunnel", () => void this.run(() => invoke<ShareView>("share_stop")));
      stop.disabled = this.busy;
      foot.append(fresh, stop);
      this.pop.append(foot);
    }
    if (this.note) this.pop.append(el("div", "sp-note", this.note));
  }

  /** Who holds the turn for raw keys, with Clear to take it back. */
  private drawTurn(): void {
    const v = view;
    const text = turnText(v);
    if (!text || !v.turn) return;
    const name = v.turn.name;
    const row = el("div", "sp-turn");
    const clear = button("sp-kick", "Clear", `Take the keys back: ${name}'s keys stop reaching the terminal`, () => void this.run(() => invoke("share_turn_clear")));
    clear.disabled = this.busy;
    row.append(el("span", "sp-say", text), clear);
    this.pop.append(row);
  }

  /** How guests' prompts reach Claude, and the offer to restart the pane's
   *  Claude with a channel, which asks before it does (plan
   *  multiplayer-prompts). */
  private drawChannel(): void {
    const v = view;
    // Whose plan the prompts run on shows on any running share; the restart
    // needs a live one (canRestart).
    if (v.status !== "live" && v.status !== "starting") return;
    const box = el("div", "sp-channel");
    box.append(el("div", "sp-say sp-prompt-note", deliveryNote(v)));
    if (canRestart(v) && !this.asking) {
      const b = button("sp-quiet", "Restart with a channel", "Prompts reach Claude tagged with the sender instead of pasted into the terminal", () => {
        this.asking = true;
        this.drawPop();
      });
      b.disabled = this.busy;
      box.append(b);
    }
    if (canRestart(v) && this.asking) {
      const ask = el("div", "sp-ask");
      const go = button("sp-primary", "Restart", "Exit Claude and resume this conversation with a channel", () => {
        this.asking = false;
        void this.run(() => invoke("share_channel_restart"), "Restarting: accept the warning in the terminal");
      });
      go.disabled = this.busy;
      const cancel = button("sp-quiet", "Cancel", "Keep pasting prompts", () => {
        this.asking = false;
        this.drawPop();
      });
      ask.append(el("div", "sp-say", RESTART_ASK), el("div", "sp-ask-row"));
      ask.lastElementChild!.append(go, cancel);
      box.append(ask);
    }
    this.pop.append(box);
  }

  /** Guests' prompts (plan multiplayer-prompts): those waiting, each with
   *  Drop, then the last few finished. Shown once a guest has sent one. */
  private drawPrompts(): void {
    const v = view;
    if (!v.prompts.length) return;
    const box = el("div", "sp-prompts");
    const wait = waiting(v);
    box.append(el("div", "sp-sub", wait.length ? `Prompts waiting (${wait.length})` : "Prompts"));
    if (v.promptLogError) box.append(el("div", "sp-say sp-prompt-error", `The prompt log isn't being written: ${v.promptLogError}`));
    for (const p of wait) {
      const row = el("div", "sp-prompt");
      row.dataset.state = p.state;
      const text = el("span", "sp-prompt-text", firstLine(p.text));
      text.title = p.text;
      const drop = button("sp-kick", "Drop", `Drop ${p.name}'s prompt: it never reaches Claude`, () => void this.run(() => invoke("share_drop", { id: p.id })));
      drop.dataset.k = `drop:${p.id}`;
      row.append(
        el("span", "sp-prompt-name", p.name),
        text,
        el("span", "sp-prompt-state", p.state === "held" ? heldText(p.why) : "next"),
        drop,
      );
      box.append(row);
    }
    for (const p of recent(v)) {
      const row = el("div", "sp-prompt sp-done");
      row.dataset.state = p.state;
      const text = el("span", "sp-prompt-text", firstLine(p.text));
      text.title = p.text;
      row.append(el("span", "sp-prompt-name", p.name), text, el("span", "sp-prompt-state", doneText(p)));
      box.append(row);
    }
    this.pop.append(box);
  }
}
