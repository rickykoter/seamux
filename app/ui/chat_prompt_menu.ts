// The chat composer's prompt-engineer button and popup menu: runs the small
// side-agent skill (chat_prompt_engineer) to rewrite and augment the current
// draft with a chosen persona mindset. Built on native popover + focusgroup
// with feature-detected fallbacks for older webviews.
import { invoke } from "./chat_transport";
import { buttonTitle, canStartRewrite, canUndoRewrite, mindsetById, MINDSETS, shouldApplyRewrite, type Mindset, type PromptHistory } from "./chat_prompt";

const SVG = "http://www.w3.org/2000/svg";

/** Four-point sparkle + small companion star. */
const SPARKLE_ICON = "M5.5 1.2 6.6 4.4 9.8 5.5 6.6 6.6 5.5 9.8 4.4 6.6 1.2 5.5 4.4 4.4zM9.8 1.5l.4 1.1 1.1.4-1.1.4-.4 1.1-.4-1.1-1.1-.4 1.1-.4z";

let nextId = 0;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function icon(d: string): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("chat-ico");
  const p = document.createElementNS(SVG, "path");
  p.setAttribute("d", d);
  svg.append(p);
  return svg;
}

export type PromptMenuHost = {
  box: HTMLTextAreaElement;
  surface(): string;
  cwd(): string;
  isOff(): boolean;
  isCmdMode(): boolean;
  note(msg: string): void;
  /** Called after the draft text is replaced so the composer resizes and updates send. */
  onDraftChanged(): void;
};

export class PromptEngineerControl {
  readonly btn: HTMLButtonElement;
  readonly pop: HTMLDivElement;
  private list: HTMLDivElement;
  private head: HTMLDivElement;
  private undoBtn: HTMLButtonElement;
  private undoSep: HTMLHRElement;
  private items: HTMLButtonElement[] = [];

  private gen = 0;
  /** Per-surface in-flight rewrite, so pane A's run never blocks pane B. */
  private inflight = new Map<string, { gen: number; mindset: string }>();
  private history = new Map<string, PromptHistory>();
  private enterOnOpen = false;
  private pointerTrigger = false;
  private fallbackOpen = false;

  private readonly hasPopover: boolean;
  private readonly hasInvoker: boolean;
  private readonly hasAnchor: boolean;
  private readonly hasFocusgroup: boolean;

  constructor(private host: PromptMenuHost) {
    const uid = ++nextId;
    const btnId = `chat-pe-btn-${uid}`;
    const menuId = `chat-pe-menu-${uid}`;

    this.hasPopover = typeof HTMLElement !== "undefined" && Object.hasOwn(HTMLElement.prototype, "popover");
    this.hasInvoker = typeof HTMLButtonElement !== "undefined" && "commandForElement" in HTMLButtonElement.prototype;
    this.hasAnchor = typeof CSS !== "undefined" && typeof CSS.supports === "function" && CSS.supports("position-area", "block-end");
    this.hasFocusgroup = typeof HTMLElement !== "undefined" && "focusGroup" in HTMLElement.prototype;

    // Trigger button
    this.btn = el("button", "chat-pe-btn");
    this.btn.id = btnId;
    this.btn.type = "button";
    this.btn.setAttribute("aria-label", "Prompt engineer");
    this.btn.setAttribute("aria-haspopup", "menu");
    this.btn.setAttribute("aria-expanded", "false");
    if (this.hasPopover && this.hasInvoker) {
      this.btn.setAttribute("commandfor", menuId);
      this.btn.setAttribute("command", "toggle-popover");
    }
    this.btn.append(icon(SPARKLE_ICON));

    // Popover placed immediately after its trigger (no implicit aria-details).
    this.pop = el("div", "chat-pe-menu");
    this.pop.id = menuId;
    if (this.hasPopover) this.pop.setAttribute("popover", "auto");
    else this.pop.hidden = true;

    this.head = el("div", "chat-pe-head", "Prompt engineer · pick a mindset");

    this.list = el("div", "chat-pe-list");
    this.list.setAttribute("focusgroup", "menu nomemory");
    this.list.setAttribute("aria-labelledby", btnId);

    this.undoBtn = el("button", "chat-pe-item chat-pe-undo");
    this.undoBtn.type = "button";
    this.undoBtn.hidden = true;
    this.undoBtn.append(
      el("span", "chat-pe-name", "Restore original draft"),
      el("span", "chat-pe-blurb", "Undo the last prompt-engineer rewrite"),
    );
    this.undoBtn.addEventListener("click", () => this.undo());

    this.undoSep = el("hr", "chat-pe-sep");
    this.undoSep.setAttribute("aria-hidden", "true");
    this.undoSep.hidden = true;

    this.list.append(this.undoBtn, this.undoSep);

    for (const m of MINDSETS) {
      const b = el("button", "chat-pe-item");
      b.type = "button";
      b.dataset.mindset = m.id;
      b.append(
        el("span", "chat-pe-name", m.label),
        el("span", "chat-pe-blurb", m.blurb),
      );
      b.addEventListener("click", () => void this.run(m));
      this.items.push(b);
      this.list.append(b);
    }

    this.pop.append(this.head, this.list);
    this.wireEvents();
    this.sync();
  }

  /** Both nodes in order, to append right after the textarea in the composer row. */
  nodes(): [HTMLButtonElement, HTMLDivElement] {
    return [this.btn, this.pop];
  }

  /** Clear undo history for a chat pane (e.g. after its prompt was sent). */
  clearHistory(surface: string): void {
    if (this.history.delete(surface)) this.sync();
  }

  /** Refresh button visibility, disabled state, tooltip, and menu items. */
  sync(): void {
    const off = this.host.isOff();
    const cmd = this.host.isCmdMode();
    const draft = this.host.box.value;
    const hasDraft = draft.trim().length > 0;
    const surface = this.host.surface();
    const active = this.inflight.get(surface);
    const busy = !!active;
    const activeMindset = active?.mindset ?? "";
    const hist = this.history.get(surface);

    this.btn.hidden = cmd;
    this.btn.disabled = off || busy;
    this.btn.classList.toggle("busy", busy);
    this.btn.title = buttonTitle(busy, activeMindset, hasDraft);

    if (cmd || off) this.close(false);

    const showUndo = canUndoRewrite(hist, draft);
    this.undoBtn.hidden = !showUndo;
    this.undoSep.hidden = !showUndo;

    this.head.textContent = busy
      ? `Rewriting as ${mindsetById(activeMindset)?.label ?? "Prompt Engineer"}…`
      : hasDraft
        ? "Prompt engineer · pick a mindset"
        : "Write a prompt first, then pick a mindset";
    this.head.classList.toggle("empty", !hasDraft && !busy);

    const runnable = canStartRewrite(draft, busy, off, cmd);
    for (const item of this.items) {
      item.disabled = !runnable;
    }
  }

  /** Close the menu if open. */
  close(refocus = false): void {
    if (!this.isOpen()) return;
    if (this.hasPopover) {
      try {
        this.pop.hidePopover();
      } catch {
        // Ignore if already closed or disconnected.
      }
    } else {
      this.fallbackOpen = false;
      this.pop.hidden = true;
      this.btn.setAttribute("aria-expanded", "false");
    }
    if (refocus) this.btn.focus();
  }

  private isOpen(): boolean {
    if (this.hasPopover) {
      try {
        return this.pop.matches(":popover-open");
      } catch {
        return false;
      }
    }
    return this.fallbackOpen;
  }

  private openMenu(enter: boolean): void {
    this.sync();
    this.enterOnOpen = enter;
    if (this.hasPopover) {
      if (this.hasInvoker) {
        this.btn.click();
      } else {
        try {
          (this.pop as HTMLElement & { showPopover(o?: { source?: HTMLElement }): void }).showPopover({ source: this.btn });
        } catch {
          this.pop.showPopover();
        }
      }
    } else {
      this.fallbackOpen = true;
      this.pop.hidden = false;
      this.btn.setAttribute("aria-expanded", "true");
      this.positionFallback();
      if (enter) this.focusFirst();
    }
  }

  private enabledItems(): HTMLButtonElement[] {
    return [this.undoBtn, ...this.items].filter((b) => !b.hidden && !b.disabled);
  }

  private focusFirst(): void {
    const first = this.enabledItems()[0];
    if (first) first.focus({ preventScroll: true });
    else this.btn.focus({ preventScroll: true });
  }

  private positionFallback(): void {
    if (this.hasAnchor) return;
    const r = this.btn.getBoundingClientRect();
    const popRect = this.pop.getBoundingClientRect();
    const w = popRect.width || 280;
    const h = popRect.height || 320;
    const gap = 6;
    const pad = 8;

    let left = r.right - w;
    if (left < pad) left = pad;
    if (left + w > window.innerWidth - pad) left = Math.max(pad, window.innerWidth - pad - w);

    let top = r.top - h - gap;
    if (top < pad) top = Math.min(window.innerHeight - pad - h, r.bottom + gap);
    top = Math.max(pad, top);

    this.pop.style.left = `${Math.round(left)}px`;
    this.pop.style.top = `${Math.round(top)}px`;
  }

  private wireEvents(): void {
    this.btn.addEventListener("pointerdown", () => {
      this.pointerTrigger = true;
    });

    this.btn.addEventListener("click", () => {
      const fromPointer = this.pointerTrigger;
      this.pointerTrigger = false;
      this.sync();
      if (this.hasPopover && this.hasInvoker) {
        if (!fromPointer && !this.isOpen()) this.enterOnOpen = true;
        return;
      }
      if (this.isOpen()) this.close(false);
      else this.openMenu(!fromPointer);
    });

    this.btn.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && this.isOpen()) {
        // Stop Escape from bubbling to ChatView and interrupting a running turn.
        e.preventDefault();
        e.stopPropagation();
        this.close(true);
        return;
      }
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        if (!this.isOpen()) this.openMenu(true);
        else this.focusFirst();
      }
    });

    if (this.hasPopover) {
      this.pop.addEventListener("toggle", (e) => {
        const te = e as ToggleEvent;
        const open = te.newState === "open";
        this.btn.setAttribute("aria-expanded", String(open));
        if (open) {
          this.sync();
          this.positionFallback();
          if (this.enterOnOpen) {
            this.enterOnOpen = false;
            this.focusFirst();
          }
        } else {
          this.enterOnOpen = false;
        }
      });
    } else {
      // Light-dismiss fallback when native Popover API is absent.
      document.addEventListener("mousedown", (e) => {
        if (!this.fallbackOpen) return;
        const t = e.target as Node | null;
        if (t && (this.pop.contains(t) || this.btn.contains(t))) return;
        this.close(false);
      }, true);
    }

    // Hover follows focus without a focus ring.
    this.list.addEventListener("pointermove", (e) => {
      const item = (e.target as Element | null)?.closest<HTMLButtonElement>("button.chat-pe-item");
      if (!item || item.disabled || document.activeElement === item) return;
      item.focus({ preventScroll: true });
    });

    // Escape closes and returns focus to trigger; Tab leaves cleanly.
    this.pop.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        this.close(true);
      } else if (e.key === "Tab") {
        this.close(false);
      }
    });

    // Feature-detected focusgroup fallback for browsers without native focusgroup.
    if (!this.hasFocusgroup) {
      this.list.setAttribute("role", "menu");
      for (const item of [this.undoBtn, ...this.items]) {
        item.setAttribute("role", "menuitem");
      }
      this.list.addEventListener("keydown", (e) => {
        if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) return;
        const items = this.enabledItems();
        if (!items.length) return;
        const cur = items.indexOf(document.activeElement as HTMLButtonElement);
        let next: number;
        if (e.key === "Home") next = 0;
        else if (e.key === "End") next = items.length - 1;
        else if (cur < 0) next = e.key === "ArrowUp" ? items.length - 1 : 0;
        else next = (cur + (e.key === "ArrowUp" ? -1 : 1) + items.length) % items.length;
        e.preventDefault();
        e.stopImmediatePropagation();
        items[next].focus({ preventScroll: true });
      }, true);
    }
  }

  private undo(): void {
    const surface = this.host.surface();
    const hist = this.history.get(surface);
    this.close(false);
    if (!hist) return;
    this.host.box.value = hist.original;
    this.history.delete(surface);
    this.host.onDraftChanged();
    this.host.box.focus();
    this.host.box.setSelectionRange(hist.original.length, hist.original.length);
    this.host.note("Restored original prompt");
    this.sync();
  }

  private async run(m: Mindset): Promise<void> {
    this.close(false);
    const surface = this.host.surface();
    const original = this.host.box.value;
    const busy = this.inflight.has(surface);
    if (!canStartRewrite(original, busy, this.host.isOff(), this.host.isCmdMode())) {
      if (!original.trim()) {
        this.host.note("Write a rough prompt first, then pick a mindset to rewrite it");
        this.host.box.focus();
      }
      return;
    }

    const cwd = this.host.cwd();
    const myGen = ++this.gen;
    this.inflight.set(surface, { gen: myGen, mindset: m.id });
    this.sync();

    try {
      const res = await invoke<{ prompt?: string; mindset?: string }>("chat_prompt_engineer", {
        prompt: original,
        mindset: m.id,
        cwd: cwd || null,
      });
      if (this.inflight.get(surface)?.gen !== myGen) return;
      const sameSurface = this.host.surface() === surface;
      const rewritten = typeof res?.prompt === "string" ? res.prompt.trim() : "";
      if (!rewritten) {
        if (sameSurface) this.host.note("Prompt engineer returned an empty rewrite");
        return;
      }
      if (!shouldApplyRewrite(sameSurface, this.host.isCmdMode(), this.host.isOff(), this.host.box.value, original)) {
        if (sameSurface && !this.host.isCmdMode() && !this.host.isOff() && this.host.box.value.trim()) {
          this.host.note("Draft changed while rewriting; kept your edits");
        }
        return;
      }
      this.history.set(surface, { original, rewritten, mindset: m.id });
      this.host.box.value = rewritten;
      this.host.onDraftChanged();
      this.host.box.focus();
      this.host.box.setSelectionRange(rewritten.length, rewritten.length);
      this.host.note(`Rewritten with ${m.label} mindset`);
    } catch (e) {
      if (this.inflight.get(surface)?.gen === myGen && this.host.surface() === surface) {
        this.host.note(String(e));
      }
    } finally {
      if (this.inflight.get(surface)?.gen === myGen) {
        this.inflight.delete(surface);
        this.sync();
      }
    }
  }
}
