// Floating selection hover menu for the chat feed: appears above highlighted
// text with Copy and Quote actions. Built on a manual popover toolbar with
// focusgroup + roving-tabindex fallback and accessible status announcements.
import {
  computeMenuPosition,
  formatQuote,
  hasSelectionText,
  isRectVisibleIn,
  normalizeSelectedText,
  type Rect,
} from "./chat_selection";

const SVG = "http://www.w3.org/2000/svg";
const COPY_ICON = "M4 4h6v6H4zM2 8V2h6";
const CHECK_ICON = "M2.5 6.5 5 9l4.5-5.5";
const QUOTE_ICON = "M2.2 6.5h2.6v3H2.2zM2.2 6.5c0-2.1 1-3.4 2.6-4M7.2 6.5h2.6v3H7.2zM7.2 6.5c0-2.1 1-3.4 2.6-4";

const DEBOUNCE_MS = 40;
const FEEDBACK_MS = 1600;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function svgIcon(d: string): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("chat-ico");
  const p = document.createElementNS(SVG, "path");
  p.setAttribute("d", d);
  svg.append(p);
  return svg;
}

function legacyCopy(text: string): boolean {
  const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null;
  const field = document.createElement("textarea");
  field.value = text;
  field.setAttribute("readonly", "");
  field.style.cssText = "position:fixed;inset-block-start:0;opacity:0;pointer-events:none";
  document.body.append(field);
  field.select();
  try {
    return document.execCommand("copy");
  } catch {
    return false;
  } finally {
    field.remove();
    prev?.focus({ preventScroll: true });
  }
}

function isEditableTarget(node: Node | null): boolean {
  const elNode = node instanceof Element ? node : node?.parentElement ?? null;
  return !!elNode?.closest("input, textarea, select, [contenteditable='true'], [contenteditable='']");
}

export type SelectionMenuHost = {
  feed: HTMLElement;
  /** Whether the composer is currently able to accept a quoted draft. */
  canQuote(): boolean;
  /** Insert formatted quote text into the chat composer. */
  quote(text: string): void;
};

export class ChatSelectionMenu {
  readonly pop: HTMLDivElement;
  readonly live: HTMLSpanElement;
  private bar: HTMLDivElement;
  private copyBtn: HTMLButtonElement;
  private copyIco: SVGSVGElement;
  private copyLabel: HTMLSpanElement;
  private sep: HTMLSpanElement;
  private quoteBtn: HTMLButtonElement;
  private items: HTMLButtonElement[];

  private readonly hasPopover: boolean;
  private readonly hasFocusgroup: boolean;
  private fallbackOpen = false;
  private selectedText = "";
  private dragging = false;
  private pressing = false;
  private copying = false;
  private debounceTimer = 0;
  private feedbackTimer = 0;
  private lastAnnouncement = "";

  constructor(private host: SelectionMenuHost) {
    this.hasPopover = typeof HTMLElement !== "undefined" && Object.hasOwn(HTMLElement.prototype, "popover");
    this.hasFocusgroup = typeof HTMLElement !== "undefined" && "focusGroup" in HTMLElement.prototype;

    this.pop = el("div", "chat-sel-menu");
    if (this.hasPopover) this.pop.setAttribute("popover", "manual");
    else this.pop.hidden = true;

    this.bar = el("div", "chat-sel-bar");
    this.bar.setAttribute("role", "toolbar");
    this.bar.setAttribute("focusgroup", "toolbar wrap");
    this.bar.setAttribute("aria-label", "Selection actions");

    this.copyBtn = el("button", "chat-sel-btn");
    this.copyBtn.type = "button";
    this.copyBtn.title = "Copy selected text";
    this.copyIco = svgIcon(COPY_ICON);
    this.copyLabel = el("span", "", "Copy");
    this.copyBtn.append(this.copyIco, this.copyLabel);

    this.sep = el("span", "chat-sel-sep");
    this.sep.setAttribute("role", "separator");
    this.sep.setAttribute("aria-orientation", "vertical");

    this.quoteBtn = el("button", "chat-sel-btn");
    this.quoteBtn.type = "button";
    this.quoteBtn.title = "Quote in chat";
    this.quoteBtn.append(svgIcon(QUOTE_ICON), el("span", "", "Quote"));

    this.items = [this.copyBtn, this.quoteBtn];
    this.bar.append(this.copyBtn, this.sep, this.quoteBtn);
    this.pop.append(this.bar);

    // Always-mounted live region outside the toolbar for reliable SR announcements.
    this.live = el("span", "chat-sr");
    this.live.setAttribute("role", "status");

    this.wireEvents();
  }

  /** Nodes to append to the chat view container. */
  nodes(): [HTMLDivElement, HTMLSpanElement] {
    return [this.pop, this.live];
  }

  /** Hide the menu and reset transient state (e.g. when switching chats). */
  close(): void {
    clearTimeout(this.debounceTimer);
    this.debounceTimer = 0;
    this.dragging = false;
    this.pressing = false;
    this.copying = false;
    this.selectedText = "";
    this.resetCopyFeedback();
    this.hide();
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

  private show(): void {
    if (this.isOpen()) return;
    if (this.hasPopover) {
      try {
        this.pop.showPopover();
      } catch {
        // Ignore if disconnected.
      }
    } else {
      this.fallbackOpen = true;
      this.pop.hidden = false;
    }
  }

  private hide(): void {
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
    }
  }

  private announce(message: string): void {
    // Append NBSP when repeating the exact same message so VoiceOver announces it again.
    let next = message;
    if (next === this.lastAnnouncement) next += "\u00A0";
    this.lastAnnouncement = next;
    this.live.textContent = "";
    requestAnimationFrame(() => {
      this.live.textContent = next;
    });
  }

  private resetCopyFeedback(): void {
    clearTimeout(this.feedbackTimer);
    this.feedbackTimer = 0;
    this.copyBtn.removeAttribute("data-copied");
    this.copyBtn.removeAttribute("data-failed");
    this.setCopyIcon(COPY_ICON);
    this.copyLabel.textContent = "Copy";
  }

  private setCopyIcon(d: string): void {
    const p = this.copyIco.firstChild as SVGPathElement | null;
    if (p) p.setAttribute("d", d);
  }

  private reportCopy(ok: boolean): void {
    clearTimeout(this.feedbackTimer);
    this.copyBtn.removeAttribute("data-copied");
    this.copyBtn.removeAttribute("data-failed");
    void this.copyBtn.offsetWidth;
    if (ok) {
      this.copyBtn.setAttribute("data-copied", "");
      this.setCopyIcon(CHECK_ICON);
      this.copyLabel.textContent = "Copied";
      this.announce("Copied");
    } else {
      this.copyBtn.setAttribute("data-failed", "");
      this.setCopyIcon(COPY_ICON);
      this.copyLabel.textContent = "Copy failed";
      this.announce("Copy failed");
    }
    this.feedbackTimer = window.setTimeout(() => {
      this.resetCopyFeedback();
      this.pressing = false;
      if (!this.pop.contains(document.activeElement)) {
        this.sync();
      }
    }, FEEDBACK_MS);
  }

  private async onCopy(): Promise<void> {
    const text = this.selectedText;
    if (!text) return;
    this.copying = true;
    let ok = false;
    try {
      await navigator.clipboard.writeText(text);
      ok = true;
    } catch {
      ok = legacyCopy(text);
    } finally {
      this.copying = false;
    }
    this.reportCopy(ok);
  }

  private onQuote(): void {
    if (!this.host.canQuote()) return;
    const quoted = formatQuote(this.selectedText);
    if (!quoted) return;
    this.pressing = false;
    this.host.quote(quoted);
    this.announce("Quoted in chat");
    try {
      window.getSelection()?.removeAllRanges();
    } catch {
      // Ignore if selection cannot be cleared.
    }
    this.close();
  }

  private extractSelection(): { text: string; rect: Rect } | null {
    if (typeof matchMedia === "function" && !matchMedia("(pointer: fine)").matches) return null;
    const feed = this.host.feed;
    if (!feed.isConnected || feed.offsetWidth === 0 || feed.offsetHeight === 0) return null;

    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    if (isEditableTarget(document.activeElement)) return null;

    const rawRange = sel.getRangeAt(0);
    if (!feed.contains(rawRange.startContainer)) return null;
    if (isEditableTarget(rawRange.startContainer) || isEditableTarget(rawRange.endContainer)) return null;

    // A triple-click can end at offset 0 of the next sibling outside the feed:
    // clip the range end to the feed and accept when no text outside the feed
    // was included. Read sel.toString() for the actual text so block-level
    // line breaks between Markdown elements are preserved.
    let activeRange = rawRange;
    if (!feed.contains(rawRange.endContainer)) {
      const clipped = rawRange.cloneRange();
      try {
        clipped.setEnd(feed, feed.childNodes.length);
      } catch {
        return null;
      }
      if (clipped.toString() !== rawRange.toString()) return null;
      activeRange = clipped;
    }

    const raw = sel.toString();
    if (!hasSelectionText(raw)) return null;

    let domRect = activeRange.getBoundingClientRect();
    if (domRect.width === 0 && domRect.height === 0) {
      const first = activeRange.getClientRects()[0];
      if (!first) return null;
      domRect = first;
    }

    const rect: Rect = {
      left: domRect.left,
      top: domRect.top,
      right: domRect.right,
      bottom: domRect.bottom,
      width: domRect.width,
      height: domRect.height,
    };
    const feedDom = feed.getBoundingClientRect();
    const feedRect: Rect = {
      left: feedDom.left,
      top: feedDom.top,
      right: feedDom.right,
      bottom: feedDom.bottom,
      width: feedDom.width,
      height: feedDom.height,
    };
    if (!isRectVisibleIn(rect, feedRect)) return null;

    return { text: normalizeSelectedText(raw), rect };
  }

  private position(selRect: Rect): void {
    const popRect = this.pop.getBoundingClientRect();
    const feedDom = this.host.feed.getBoundingClientRect();
    const pos = computeMenuPosition(
      selRect,
      { width: popRect.width || 148, height: popRect.height || 34 },
      { width: window.innerWidth, height: window.innerHeight },
      {
        left: feedDom.left,
        top: feedDom.top,
        right: feedDom.right,
        bottom: feedDom.bottom,
        width: feedDom.width,
        height: feedDom.height,
      },
    );
    this.pop.style.left = `${pos.left}px`;
    this.pop.style.top = `${pos.top}px`;
    this.pop.dataset.placement = pos.placement;
  }

  private scheduleSync(): void {
    clearTimeout(this.debounceTimer);
    this.debounceTimer = window.setTimeout(() => {
      this.debounceTimer = 0;
      this.sync();
    }, DEBOUNCE_MS);
  }

  private sync(): void {
    if (this.dragging) return;
    const hit = this.extractSelection();
    if (!hit) {
      if (this.pressing || this.pop.contains(document.activeElement)) return;
      this.selectedText = "";
      this.resetCopyFeedback();
      this.hide();
      return;
    }
    if (hit.text !== this.selectedText) {
      this.resetCopyFeedback();
    }
    this.selectedText = hit.text;
    const canQuote = this.host.canQuote();
    this.quoteBtn.hidden = !canQuote;
    this.sep.hidden = !canQuote;
    if (!this.hasFocusgroup && !canQuote && this.quoteBtn.tabIndex === 0) {
      this.copyBtn.tabIndex = 0;
      this.quoteBtn.tabIndex = -1;
    }
    this.show();
    this.position(hit.rect);
  }

  private wireEvents(): void {
    const feed = this.host.feed;

    // Keep the live selection intact when pressing a button in the hover menu.
    this.pop.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      this.pressing = true;
    });
    this.pop.addEventListener("focusout", () => {
      queueMicrotask(() => {
        if (!this.pop.contains(document.activeElement) && !this.pressing) {
          this.sync();
        }
      });
    });

    this.copyBtn.addEventListener("click", () => {
      void this.onCopy();
    });
    this.quoteBtn.addEventListener("click", () => {
      this.onQuote();
    });

    feed.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      this.dragging = true;
      this.pressing = false;
      if (this.isOpen()) this.hide();
    });

    window.addEventListener("pointerdown", (e) => {
      if (e.target instanceof Node && this.pop.contains(e.target)) return;
      this.pressing = false;
    });
    window.addEventListener("pointerup", () => {
      if (this.dragging) {
        this.dragging = false;
        this.scheduleSync();
        return;
      }
      if (this.pressing) {
        window.setTimeout(() => {
          if (this.pressing && !this.copying && !this.feedbackTimer) {
            this.pressing = false;
            this.sync();
          }
        }, 0);
      }
    });
    window.addEventListener("pointercancel", () => {
      this.dragging = false;
      this.pressing = false;
    });
    window.addEventListener("blur", () => {
      this.dragging = false;
      this.pressing = false;
    });

    document.addEventListener("selectionchange", () => {
      if (this.dragging) return;
      this.scheduleSync();
    });

    // Reposition smoothly while scrolling the feed or resizing the window.
    feed.addEventListener(
      "scroll",
      () => {
        if (!this.isOpen() && !this.selectedText) return;
        this.sync();
      },
      { passive: true },
    );
    window.addEventListener(
      "resize",
      () => {
        if (this.isOpen()) this.sync();
      },
      { passive: true },
    );

    // Capture Escape before ChatView.el's bubbling Escape handler interrupts a running turn.
    document.addEventListener(
      "keydown",
      (e) => {
        if (e.key !== "Escape" || !this.isOpen()) return;
        const hadFocus = this.pop.contains(document.activeElement);
        e.preventDefault();
        e.stopPropagation();
        this.close();
        if (hadFocus) this.host.feed.focus({ preventScroll: true });
      },
      { capture: true },
    );

    // Roving tabindex fallback when native focusgroup is unsupported.
    if (!this.hasFocusgroup) {
      this.items.forEach((b, i) => (b.tabIndex = i === 0 ? 0 : -1));
      this.bar.addEventListener("focusin", ({ target }) => {
        if (target instanceof HTMLButtonElement && this.items.includes(target) && !target.hidden) {
          this.items.forEach((b) => (b.tabIndex = b === target ? 0 : -1));
        }
      });
      this.bar.addEventListener("keydown", (e) => {
        const visible = this.items.filter((b) => !b.hidden);
        const cur = document.activeElement instanceof HTMLButtonElement ? visible.indexOf(document.activeElement) : -1;
        if (cur < 0 || visible.length < 2) return;
        const rtl = getComputedStyle(this.bar).direction === "rtl";
        let next = -1;
        if (e.key === "ArrowRight") next = (cur + (rtl ? -1 : 1) + visible.length) % visible.length;
        else if (e.key === "ArrowLeft") next = (cur + (rtl ? 1 : -1) + visible.length) % visible.length;
        else if (e.key === "Home") next = 0;
        else if (e.key === "End") next = visible.length - 1;
        if (next < 0) return;
        e.preventDefault();
        visible[next].focus();
      });
    }
  }
}
