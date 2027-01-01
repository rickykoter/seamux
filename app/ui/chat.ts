// A chat pane in the Sheet: its feed (markdown, folded thinking, tool cards
// with their diffs and output, hook chips), and a composer that sends, or
// queues while a turn runs. The relay's lines come through chat_app.rs's
// chat_attach; chat_model.ts makes the state they describe, and this file
// draws it. The Sheet mounts it in the pane's TermSlot (native.ts) when the
// pane's Tile has view "chat".
import { follow, invoke, own as ownChat, stream, transport } from "./chat_transport";
import { feedSaid, findVoyage, listNote, type Listed } from "./voyages_model";
import { linkChip, loadRefSites, refCards, refsInto, setRefRepo, watchCodePath } from "./chat_refchip";
import { mdBlocks, type Block, type Span } from "./bosun_model";
import "./chat.css";
import {
  stableCut, textEdit, keyedDiff, toolShape, cardShape, nextPinned, REPIN_GAP, type CardShape, type Question,
  apply, contextGauge, ownPrompts, recallStep, editBack, canEditQueued, compactOffer, answerWithFiles, COMPACT_FROM, type CacheClock, type Recall, oldRelay, noVerdict, refuser, refusedBy, settled, clipOutput, composerKey, endText, infoTone, infoLabel, tokens, lastingChoices, permissionChoices, denyResponse, oldestWaiting, pinnedWaiting, waitingPosition, answeredCount, questionsOf, questionResponse,
  imageSizeText, refusalParts, hookGroups, answerWords, answerPicks, refusedHook, slashMatches, slashRoute, BTW, VOYAGE, modeName, modelLabel, pillModes, pillModels, type Choice, type SlashItem, fresh, heldLine, sleepWords, queueCount, noteText, toolDiff, toolState, toolSummary,
  groupTurns, activitySummary, isEmptyThinking, busyStep, busyWord, isInFlight, rawName, type ActivitySummary, type Turn,
  type Chat, type Ev, type ExtItem, type Item, type Line, type Tool,
} from "./chat_model";
import { chatTurns } from "./chat_turns";
import { pasteNeedsClip, pastePrefersImage } from "./chat_turns_model";
import { PromptEngineerControl } from "./chat_prompt_menu";
import { ChatSelectionMenu } from "./chat_selection_menu";
import { GLYPH, ShellPart } from "./chat_shell_view";
import { AsidePart } from "./chat_aside";
import { bandText, drawBand, hotkeyButton, type BandActs } from "./chat_band";
import { LanesView } from "./chat_lanes";
import { blockBody, isSpawn, type LanesEntry } from "./chat_lanes_model";
import { ringPart, stackPart } from "./chat_glyphs";
import { ChatSea, seaLetters, seaPhase } from "./chat_sea";
import { company, sceneOf } from "./chat_sea_model";
import { ChatSearch, searchable, type Searchable } from "./chat_search";
import { ChatWaypoints, type Ref } from "./chat_waypoints";
import { promptRenameWorkspace } from "./renamews";
import { glide } from "./motion";
import { isWindowHidden, onShown } from "./seen";

/** What an extension of the chat view may reach: the chat, its pane, the
 *  composer's box, and ways to redraw an entry or the dock and to say
 *  something. */
export type ChatHost = {
  /** What an empty box invites, for the placeholder. */
  idleSay(): string;
  chat(): Chat;
  surface(): string;
  box: HTMLTextAreaElement;
  /** The box holds a shell command, not a message (command mode). */
  cmd(): boolean;
  redraw(key: string): void;
  dock(): void;
  note(m: string): void;
  /** Send `text` as the person's turn in chat pane `surface` now (a chip's
   *  Send): rejects when the relay refuses it, and the caller keeps the text. */
  say(surface: string, text: string): Promise<void>;
  /** `text` went from chat `surface`'s box, shown or not. */
  took(surface: string, text: string): void;
  /** Put `text` in the composer, to edit and send. */
  draft(text: string): void;
  /** A chart's card, drawn under feed entry `key` (chat_cards.ts). */
  chartCard(id: string, key: string): HTMLElement | null;
  /** Files dropped at (x, y): true when a card there took them. */
  takeDrop(x: number, y: number, paths: string[]): boolean;
};

/** The small boat rocking on a wave line: the swap loader's, while a chat
 *  loads. A turn's own boat is the strip's (chat_sea.ts). */
function boatSvg(): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 22 14");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("chat-boat");
  const hull = document.createElementNS(SVG, "g");
  hull.classList.add("chat-boat-hull");
  for (const [d, cls] of [["M11 1.5v7.5", "mast"], ["M11 2 16 8h-5z", "sail"], ["M10.4 3.5 6.5 8h3.9z", "jib"], ["M5 9.5h12l-2 2.5H7z", "body"]] as const) {
    const p = document.createElementNS(SVG, "path");
    p.setAttribute("d", d);
    p.classList.add(`chat-boat-${cls}`);
    hull.append(p);
  }
  // A crest every 11px (q then t: up, then the mirror down); it drifts
  // one crest left a swell, so the loop has no seam.
  const wave = document.createElementNS(SVG, "path");
  wave.setAttribute("d", "M0 12.5q2.75-1.5 5.5 0t5.5 0 5.5 0 5.5 0 5.5 0 5.5 0");
  wave.classList.add("chat-boat-wave");
  svg.append(hull, wave);
  return svg;
}

/** The chat view's one extension seam (ADR): each hook is
 *  called at one point, and does nothing when unset. */
export interface ChatExt {
  /** Each relay line, once the model has applied it. */
  line?(l: Line, c: Chat): void;
  /** An ext entry's node (chat_model's ExtItem). */
  draw?(it: ExtItem, c: Chat): HTMLElement;
  /** More nodes for an open tool card's body. */
  tool?(t: Tool, c: Chat): Node[];
  /** A card of its own for a tool call (a visual reply), drawn in place of
   *  the folded tool card; null for the usual card. */
  toolCard?(t: Tool, c: Chat): HTMLElement | null;
  /** Whether an entry must stay outside a turn's folded activity row. */
  standalone?(it: Item): boolean;
  /** Opens a subagent's live transcript beside the chat, for its lane's
   *  "Open as tab"; null when it has none. */
  agentTab?(t: Tool, c: Chat): (() => void) | null;
  /** A key in the composer, before the view's own: true when taken. */
  key?(e: KeyboardEvent): boolean;
  /** The text about to be sent: what to send instead. */
  compose?(text: string): string;
  /** Pills after the model and mode ones. */
  pills?(c: Chat): Node[];
  /** More of the status line below the feed. */
  status?(c: Chat): Node[];
  /** Chips above the composer, beside the queue (the chart news chip). */
  dockParts?(c: Chat): Node[];
  /** What goes with the next send besides its text (images), or null. A
   *  send with attachments may have no text. */
  attachments?(): { images: unknown[] } | null;
  /** The relay took what was sent in chat `surface`, shown or not. */
  sent?(surface: string): void;
  /** Another chat is shown, still loading: what waits in the composer is its
   *  own from here on. */
  swapped?(): void;
  /** Words before the composer's hint. */
  hint?(c: Chat): string;
  /** More nodes for a message the person sent. */
  user?(it: Extract<Item, { k: "user" }>): Node[];
}

// A page that starts (or reloads) owns no chat yet: attachments its last
// life left would keep streaming to a page that is gone. As pty_reset does,
// the first chat view ends every attachment the app holds, a second window's
// too; the app has one Dock window, so that is this page's own. It waits for
// the first view, not this module's load: the transport is set after the
// modules it imports (chat_transport_app.ts) have loaded, this one among them.
// Every attach waits for it, so the reset can't end an attach made after it.
let reset: Promise<void> | null = null;

const SVG = "http://www.w3.org/2000/svg";

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

/** Update an element's plain text in place, keeping its Text node so inner
 *  scroll and any selection before the changed tail hold. */
function patchText(node: HTMLElement, next: string): void {
  const first = node.firstChild;
  if (node.childNodes.length === 1 && first instanceof Text) {
    const ed = textEdit(first.data, next);
    if (!ed) return;
    if (ed.drop === 0 && ed.at === first.data.length) first.appendData(ed.add);
    else first.replaceData(ed.at, ed.drop, ed.add);
    return;
  }
  if (node.textContent !== next) node.textContent = next;
}

/** Place `node` inside `parent` before `before`. Uses moveBefore when moving
 *  an already-connected node so scroll, focus and frames stay intact; keeps
 *  any text selection and focus inside `node` across cross-parent moves, and
 *  restores inner scroll offsets when falling back to insertBefore. */
function moveOrInsert(parent: ParentNode, node: Node, before: ChildNode | null): void {
  if (node.parentNode === parent && node.nextSibling === before) return;
  const active = node.isConnected && document.activeElement instanceof HTMLElement && node.contains(document.activeElement) ? document.activeElement : null;
  const caret =
    active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement
      ? { start: active.selectionStart, end: active.selectionEnd, dir: active.selectionDirection ?? undefined }
      : null;
  const sel = node.isConnected ? window.getSelection() : null;
  const savedSel =
    sel && sel.rangeCount > 0 && !sel.isCollapsed && sel.anchorNode && sel.focusNode && node.contains(sel.anchorNode) && node.contains(sel.focusNode)
      ? { an: sel.anchorNode, ao: sel.anchorOffset, fn: sel.focusNode, fo: sel.focusOffset }
      : null;
  let moved = false;
  if (node.isConnected && parent instanceof Element && parent.isConnected && "moveBefore" in parent) {
    try {
      (parent as Element & { moveBefore(n: Node, ref: Node | null): void }).moveBefore(node, before);
      moved = true;
    } catch {
      // Fall through to insertBefore when the browser rejects the move.
    }
  }
  if (!moved) {
    const scrolls: [HTMLElement, number, number][] = [];
    if (node.isConnected && node instanceof HTMLElement) {
      const scan = (e: HTMLElement) => {
        if (e.scrollTop || e.scrollLeft) scrolls.push([e, e.scrollTop, e.scrollLeft]);
      };
      scan(node);
      for (const e of node.querySelectorAll<HTMLElement>("*")) scan(e);
    }
    parent.insertBefore(node, before);
    for (const [e, top, left] of scrolls) {
      e.scrollTop = top;
      e.scrollLeft = left;
    }
  }
  if (active && active.isConnected && document.activeElement !== active) {
    active.focus({ preventScroll: true });
    if (caret && (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) && caret.start !== null && caret.end !== null) {
      try {
        active.setSelectionRange(caret.start, caret.end, caret.dir);
      } catch {
        // Ignore inputs whose type does not support selection ranges.
      }
    }
  }
  if (savedSel && sel && savedSel.an.isConnected && savedSel.fn.isConnected && (sel.isCollapsed || sel.anchorNode !== savedSel.an || sel.focusNode !== savedSel.fn)) {
    try {
      sel.setBaseAndExtent(savedSel.an, savedSel.ao, savedSel.fn, savedSel.fo);
    } catch {
      // Ignore if the browser refuses to re-apply the selection.
    }
  }
}

/** Reconcile `parent`'s children (after `after`, if given) to match `want`
 *  without touching nodes that are already in place. */
function syncChildren(parent: HTMLElement, want: Node[], after?: Node): void {
  const keep = new Set(want);
  let cur = after ? after.nextSibling : parent.firstChild;
  while (cur) {
    const nxt = cur.nextSibling;
    if (!keep.has(cur)) cur.remove();
    cur = nxt;
  }
  cur = after ? after.nextSibling : parent.firstChild;
  for (const node of want) {
    if (cur === node) cur = cur.nextSibling;
    else moveOrInsert(parent, node, cur);
  }
}

/** Whether `target` sits inside a vertically scrollable child of `stopAt`
 *  that absorbs vertical scroll in `dir` (-1 up, 1 down): either it still has
 *  room to scroll in `dir`, or its overscroll-behavior-y blocks chaining. */
function innerHandlesScroll(target: EventTarget | null, stopAt: HTMLElement, dir: -1 | 1): boolean {
  let node = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
  while (node && node !== stopAt) {
    if (node.scrollHeight > node.clientHeight + 1) {
      const st = getComputedStyle(node);
      const ov = st.overflowY;
      if (ov === "auto" || ov === "scroll" || ov === "overlay") {
        if (st.overscrollBehaviorY === "none" || st.overscrollBehaviorY === "contain") return true;
        if (dir < 0 ? node.scrollTop > 0 : node.scrollTop + node.clientHeight < node.scrollHeight - 1) return true;
      }
    }
    node = node.parentElement;
  }
  return false;
}

/** Swap `was` for `node` when an update could not keep the same root node,
 *  handling decorate() wrapping or unwrapping `was` in place. */
function replaceEntry(was: HTMLElement, node: HTMLElement, parent: ParentNode | null, next: ChildNode | null): void {
  if (node === was) return;
  if (node.contains(was)) {
    // decorate() wrapped `was` inside a new container (moving `was` out of `parent`).
    if (parent) parent.insertBefore(node, next);
  } else if (was.contains(node)) {
    // decorate() unwrapped `node` from `was`.
    if (parent) {
      moveOrInsert(parent, node, was);
      was.remove();
    }
  } else {
    was.replaceWith(node);
  }
}

type RawSlots = { box: HTMLElement; btn: HTMLButtonElement; pre: HTMLPreElement | null; what: () => unknown };

type ToolSlots = {
  tool: Tool;
  sum: HTMLElement;
  arg: HTMLElement;
  st: HTMLElement;
  built: boolean;
  stale: boolean;
  hook: HTMLParagraphElement | null;
  diff: HTMLElement | null;
  cmd: HTMLPreElement | null;
  kidsBox: HTMLElement | null;
  kids: Map<string, HTMLElement>;
  taskSum: HTMLParagraphElement | null;
  image: HTMLParagraphElement | null;
  out: HTMLPreElement | null;
  more: HTMLParagraphElement | null;
  raw: RawSlots | null;
  /** Body nodes owned by patchToolBody; any other child in the fold was added by decorate(). */
  owned: Set<Node>;
};

type DenySlots = { msg: HTMLParagraphElement; raw: RawSlots };

type ThinkSlots = {
  item: Extract<Item, { k: "thinking" }>;
  title: HTMLElement;
  body: HTMLElement | null;
  built: boolean;
  stale: boolean;
};

type QuestionBlockSlots = {
  q: Question;
  box: HTMLElement;
  optsDiv: HTMLElement;
  opts: { label: string; el: HTMLElement }[];
  preview: HTMLElement | null;
  previewLabel: string;
  otherBtn: HTMLButtonElement | null;
  otherForm: HTMLFormElement | null;
};

type CardSlots = {
  shape: CardShape;
  stubLine?: HTMLParagraphElement;
  stubWait?: HTMLSpanElement;
  stubSuffix?: string;
  sumLine?: HTMLParagraphElement;
  sumAns?: HTMLSpanElement;
  body?: HTMLElement;
  foot?: HTMLElement;
  pinBadge?: HTMLElement;
  pinDenyBtn?: HTMLButtonElement | null;
  denyForm?: HTMLFormElement | null;
  qBlocks?: QuestionBlockSlots[];
  submitBtn?: HTMLButtonElement | null;
  progEl?: HTMLSpanElement | null;
  stLine?: HTMLParagraphElement | null;
};

/** A small line icon, drawn in a 12×12 box. */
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

/** Each tool's icon: a terminal, a page, a pencil, a lens, a globe, a branch. */
const ICONS: Record<string, string> = {
  Bash: "M2 3.5 4.5 6 2 8.5M6 9h4",
  Read: "M3 1.5h4l2 2v7H3zM5 6h2.5M5 8h2.5",
  Edit: "M2 10l.6-2.4L8 2.2 9.8 4 4.4 9.4zM7 3.2 8.8 5",
  MultiEdit: "M2 10l.6-2.4L8 2.2 9.8 4 4.4 9.4zM7 3.2 8.8 5",
  Write: "M3 1.5h4l2 2v7H3zM5 5v3M3.5 6.5h3",
  Grep: "M5 2a3 3 0 1 1 0 6 3 3 0 0 1 0-6zM7.2 7.2 10 10",
  Glob: "M5 2a3 3 0 1 1 0 6 3 3 0 0 1 0-6zM7.2 7.2 10 10",
  WebFetch: "M6 1.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9zM1.5 6h9M6 1.5c-2 2.5-2 6.5 0 9M6 1.5c2 2.5 2 6.5 0 9",
  WebSearch: "M6 1.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9zM1.5 6h9M6 1.5c-2 2.5-2 6.5 0 9M6 1.5c2 2.5 2 6.5 0 9",
  Agent: "M3 2v8M3 6h3.5a2 2 0 0 0 2-2V2.5M3 6h3.5a2 2 0 0 1 2 2v1.5",
  Task: "M3 2v8M3 6h3.5a2 2 0 0 0 2-2V2.5M3 6h3.5a2 2 0 0 1 2 2v1.5",
};
const TOOL_ICON = "M6.5 2.5 9.5 5.5 5 10 2 10 2 7zM5.5 3.5l3 3";

/** Inline code. A long path or name may break after a / or :: (a <wbr>
 *  there), so a narrow table wraps a path at its folders rather than
 *  mid-name or off the edge. */
function codeSpan(s: string): HTMLElement {
  const code = el("code");
  if (s.length < 16) {
    code.textContent = s;
    return code;
  }
  const parts = s.split(/(?<=\/|::)(?=.)/);
  parts.forEach((p, k) => {
    if (k) code.append(el("wbr"));
    // A part stays whole (no break at a hyphen in `seamux-app/`) unless it
    // is too long to fit a narrow cell.
    code.append(p.length <= 24 ? el("span", "chat-seg", p) : p);
  });
  return code;
}

/** Inline marks as elements (never as HTML). */
export function spansInto<T extends HTMLElement>(into: T, spans: Span[]): T {
  for (const s of spans) {
    if (s.t === "text") refsInto(into, s.s);
    else if (s.t === "code") {
      const code = codeSpan(s.s);
      watchCodePath(code, s.s);
      into.append(code);
    }
    else if (s.t === "b") into.append(el("strong", "", s.s));
    else if (s.t === "i") into.append(el("em", "", s.s));
    else {
      const href = s.t === "link" ? s.href : s.s;
      // A link to a pull request, issue or ticket that only names it is a chip.
      const chip = linkChip(s.s, href);
      if (chip) {
        into.append(chip);
        continue;
      }
      const a = el("a", "chat-link", s.s);
      a.href = href;
      a.title = href;
      a.addEventListener("click", (ev) => {
        ev.preventDefault();
        void follow(href, ev);
      });
      into.append(a);
    }
  }
  return into;
}

/** Claude's markdown as plain elements: headings, paragraphs, lists, code,
 *  tables. `blocks`, when given, are drawn in place of `text`'s (a list
 *  item's own). */
export function mdInto<T extends HTMLElement>(box: T, text: string, blocks?: Block[]): T {
  for (const b of blocks ?? mdBlocks(text)) {
    if (b.t === "h") box.append(spansInto(el(b.level <= 2 ? "h3" : "h4", `chat-md-h l${Math.min(b.level, 4)}`), b.spans));
    else if (b.t === "p") box.append(spansInto(el("p"), b.spans));
    else if (b.t === "pre") box.append(codeBox(b.s, b.lang));
    else if (b.t === "quote") box.append(spansInto(el("blockquote", "chat-md-quote"), b.spans));
    else if (b.t === "table") {
      const wrap = el("div", "chat-md-table");
      const table = el("table");
      // A column the markdown aligns (`-:`, `:-:`) is drawn so: numbers line up.
      const cell = <K extends "th" | "td">(tag: K, spans: Span[], k: number) => {
        const c = spansInto(el(tag), spans);
        if (b.align[k]) c.style.textAlign = b.align[k];
        // A right-aligned column is figures: as narrow as they are.
        if (b.align[k] === "right") c.classList.add("num");
        if (tag === "th") c.setAttribute("scope", "col");
        return c;
      };
      const tr = el("tr");
      b.head.forEach((c, k) => tr.append(cell("th", c, k)));
      table.append(el("thead"), el("tbody"));
      table.tHead!.append(tr);
      for (const row of b.rows) {
        const r = el("tr");
        row.forEach((c, k) => r.append(cell("td", c, k)));
        table.tBodies[0].append(r);
      }
      wrap.append(table);
      // A table wider than the column scrolls (its edges shade, chat.css):
      // the keyboard can reach it to scroll it.
      wrap.tabIndex = 0;
      wrap.setAttribute("role", "region");
      wrap.setAttribute("aria-label", "Table");
      box.append(wrap);
    } else {
      // An item's first paragraph, then what is indented under it.
      const list = el(b.t);
      if (b.t === "ol" && b.start !== 1) (list as HTMLOListElement).start = b.start;
      for (const it of b.items) {
        const li = spansInto(el("li"), it.spans);
        if (it.kids.length) mdInto(li, "", it.kids);
        list.append(li);
      }
      box.append(list);
    }
  }
  return box;
}

/** A code block: capped in height (it scrolls), with a Copy button and,
 *  when the fence named one, its language in the corner. */
function codeBox(code: string, lang = ""): HTMLElement {
  const box = el("div", "chat-code-box");
  // Its language, for command mode's Run (chat_shell_view.ts).
  box.dataset.lang = lang;
  if (lang) box.append(el("span", "chat-code-lang", lang));
  const copy = el("button", "chat-copy", "Copy");
  copy.type = "button";
  copy.title = "Copy this code";
  let back = 0;
  const say = (t: string) => {
    copy.textContent = t;
    clearTimeout(back);
    back = window.setTimeout(() => (copy.textContent = "Copy"), 1500);
  };
  copy.addEventListener("click", () => {
    void navigator.clipboard.writeText(code).then(() => say("Copied"), () => say("Copy failed"));
  });
  box.append(el("pre", "chat-code", code), copy);
  return box;
}

/** How long choices just unfolded take no tap. */
const UNFOLD_MS = 350;

/** What the empty box says while `card` waits: the keys that answer it, or
 *  on a phone, which has none, where the answers are. */
function cardSay(card: Ev): string {
  if (transport().kind === "phone") return "Answer above, or type";
  const qs = card.kind === "permission" ? [] : questionsOf(card);
  const n = Math.min(9, qs.length ? qs.reduce((s, q) => s + q.options.length, 0) : permissionChoices(card).length);
  const keys = n > 1 ? `1–${n}` : "1";
  return qs.some((q) => q.multi) ? `Press ${keys} to pick, ↵ to submit` : `Press ${keys}, or type`;
}
/** The composer's placeholder while a turn runs: Enter queues. */
const QUEUE_PH = "Queue a message for after this turn";

/** The least time between two redraws of one feed entry. */
const REDRAW_MS = 100;

/** A question card's answer in words: each question's pick. */
function said(response: Record<string, unknown>): string {
  const a = ((response.updatedInput ?? {}) as { answers?: Record<string, string> }).answers ?? {};
  return Object.values(a).join("; ");
}

/** How long a relay that went away is tried again after a Resume. */
const RETRY_MS = 1000;
/** A chat being swapped in stays hidden until its relay's replay has caught
 *  up. A relay that has not said hello by this time (the Doherty threshold)
 *  shows what it has, and the rest streams in. */
const SWAP_HOLD_MS = 400;
/** Once the relay has said hello, the replay it promised is waited for this
 *  much longer. A long chat's replay can outlast SWAP_HOLD_MS, and showing it
 *  half replayed lands partway up and then jumps to the end. The outgoing
 *  chat's ghost stays up meanwhile. */
const SWAP_REPLAY_MS = 2500;
/** How long the outgoing chat's ghost takes to fade (chat.css). */
const SWAP_OUT_MS = 160;
/** A chat shows with its newest TAIL_TURNS turns drawn; the ones before them
 *  are drawn behind it, a few at a time (ChatView.drawOlder). */
const TAIL_TURNS = 12;
/** The first of those waits for the swap's fade, then one comes each
 *  FILL_GAP_MS, as many turns as take about FILL_MS to draw. */
const FILL_AFTER_MS = 220;
const FILL_GAP_MS = 16;
const FILL_MS = 12;
/** At least this many: each step also lays the whole feed out. */
const FILL_MIN = 8;
/** They hold off while the person types or scrolls, until FILL_QUIET_MS
 *  after it, though never longer than FILL_WAIT_MS. */
const FILL_QUIET_MS = 150;
const FILL_WAIT_MS = 1500;
/** How long after the last of them the feed still holds its place as what
 *  they hold (a chart's card) loads and grows. */
const FILL_STILL_MS = 5000;
/** A swap that takes longer than this trades the outgoing chat's ghost for
 *  the loader (a boat on the sea). A quicker one only crossfades, so the
 *  loader never flashes. */
const LOADER_DELAY_MS = 150;
const RETRY_FOR_MS = 30000;
/** How long a chat that has not answered since it was shown (a new one,
 *  its relay still starting) is looked for before it reads as stopped. */
const START_GRACE_MS = 4000;

export class ChatView {
  el = el("div", "chat-view");
  /** Something to say outside the feed (a refusal, a failed send). */
  onNote: (m: string) => void = () => {};
  /** Something the chat did that can be undone: say `text` with an Undo
   *  that runs `undo` (which answers what to say after). The app's pane
   *  shows it as a toast; a page without one just says nothing more. */
  onUndoable: (text: string, undo: () => Promise<string>) => void = () => {};
  /** Asked to run slash command `command` in a terminal: the pane swaps to
   *  one on this session, which runs it, and comes back on Back to chat. */
  onTerminal: (command: string) => void = () => {};
  /** Asked to show the pane's companion shell below the chat, with the
   *  keys (command mode's Shell, or a program that takes the screen). */
  onShell: () => void = () => {};
  /** Command mode: its runs' cards and Run on Claude's suggestions. */
  private shell: ShellPart;
  /** /btw's side questions to the Bosun, and their cards. */
  private aside: AsidePart;
  /** The composer runs what is typed in the chat's shell instead of
   *  sending it to Claude (`!` first, or the $ button). */
  private cmdMode = false;
  private cmdModes = new Map<string, boolean>();
  private cmdBtn = el("button", "chat-cmdbtn");
  /** Prompt-engineer button and mindset menu in the composer row. */
  private promptEng: PromptEngineerControl;
  /** Selection hover menu (Copy / Quote) for highlighted text in the feed. */
  private selMenu: ChatSelectionMenu;
  // ---- hooks for the workflow views (chat_rail.ts, chat_cards.ts) ----
  /** Above the feed: the phase rail goes here. */
  readonly top = el("div", "chat-top");
  /** The chat changed (a frame's redraw, another pane shown): its state and pane. */
  onState: (c: Chat, surface: string) => void = () => {};
  /** Each entry as drawn: the node to show for it (a workflow card), or the node itself. */
  decorate: (it: Item, node: HTMLElement) => HTMLElement = (_, node) => node;
  /** Whether an entry stays completely outside a turn's folded activity row. */
  standalone: (it: Item) => boolean = () => false;
  /** Whether an activity tool call also promotes a workflow card outside the fold. */
  hasOutCard: (it: Item) => boolean = () => false;
  /** The standalone workflow card element for a tool call where `hasOutCard` is true. */
  outCard: (it: Item) => HTMLElement | null = () => null;
  /** Whether a promoted workflow card is actually visible on screen. */
  outCardVisible: (it: Tool) => boolean = () => false;
  /** A chart's card under feed entry `key` (chat_rail gives chat_cards'). */
  chartCard: (id: string, key: string) => HTMLElement | null = () => null;
  private feed = el("div", "chat-feed");
  /** The feed and what sits on its right edge (the find bar's ticks). */
  private feedRow = el("div", "chat-feed-row");
  /** The find bar (⌘F), docked under the phase rail. */
  private find: ChatSearch;
  /** The minimap rail, prompt jumps and pins. */
  private wp: ChatWaypoints;
  /** Bumped when the chat draws or another is shown: search's docs are built again. */
  private docGen = 0;
  private docMemo: { gen: number; c: unknown; s: Searchable } | null = null;
  /** While a chat swaps in: the outgoing chat's entries, frozen over the
   *  feed until the new one is drawn, then crossfaded away. */
  private ghost: HTMLElement | null = null;
  /** The new chat's feed is held hidden until its replay reaches this seq
   *  (the hello's next_seq - 1); -2 before the hello, null when not held. */
  private holdTo: number | null = null;
  private holdTimer = 0;
  /** The boat shown over the feed while a slow swap loads, and the timer
   *  that brings it up. It stays through a second swap that follows the
   *  first, and goes at the reveal. */
  private loader: HTMLElement | null = null;
  private loaderTimer = 0;
  private dock = el("div", "chat-dock");
  /** The oldest waiting card, pinned above the composer while it waits. */
  private pinEl = el("div", "chat-pin");
  private pinId = "";
  private pinSig = "";
  /** The band a mod draws above the composer (chat_band.ts): in the dock's
   *  flow, so the feed gives it room and nothing in the thread is covered. */
  private bandEl = el("div", "chat-band");
  private bandSig = "";
  private gone = el("div", "chat-gone");
  /** A relay older than this page: a restart, once Claude is idle. */
  private old = el("div", "chat-gone chat-old");
  private held = el("p", "chat-held-line");
  private queueEl = el("div", "chat-queue");
  /** What the queue last drew. */
  private queueSig = "";
  private extDock = el("div", "chat-extdock");
  /** Shows and hides the queue (and its held line), which float over the
   *  feed's foot and cover what is there; hidden, it stays as this count. */
  private qToggle = el("button", "chat-qtoggle");
  /** The chats whose queue the person hid: kept for the app's life. */
  private queueHidden = new Set<string>();
  /** How many held messages each chat had at its last draw: a newly held
   *  one (after a Stop) waits on the person's Send, so it shows the queue. */
  private heldSeen = new Map<string, number>();
  private statusEl = el("div", "chat-status");
  /** The plugins' lines (a plan's step, a gate), under the composer: a row
   *  of their own, so the Working line above the box stays short. */
  private plugsEl = el("div", "chat-plugs");
  /** What comes and goes above the composer (Latest, the gone and old
   *  banners, the held line, the queue): it floats over the feed's foot,
   *  so the feed keeps its height while they appear and go. */
  private floatEl = el("div", "chat-float");
  private box = el("textarea", "chat-input");
  private sendBtn = el("button", "chat-send");
  private hint = el("span", "chat-hint");
  private c: Chat = fresh();
  private surface = "";
  private cwd = "";
  private id: number | null = null;
  private gen = 0;
  /** Each rendered entry's element, by its key. */
  private nodes = new Map<string, HTMLElement>();
  /** Turn containers and folded activity elements, by turn key. */
  private turnEls = new Map<string, HTMLElement>();
  private actEls = new Map<string, HTMLElement>();
  private actData = new Map<string, { items: Item[]; onlyThinking: boolean; thinkingItem: Extract<Item, { k: "thinking" }> | null }>();
  private actSigs = new Map<string, string>();
  /** Where each entry was last drawn (its turn key, and whether it sat inside
   *  the turn's activity fold). */
  private itemTurn = new Map<string, string>();
  private itemInAct = new Set<string>();
  /** Last running/status state drawn on the active turn's activity row. */
  private wasRunning = false;
  private wasStatus = "";
  private liveTurn = "";
  /** The first unit drawn, while units before it are still to draw. */
  private from = "";
  private fillTimer = 0;
  private fillSize = FILL_MIN;
  private slip = 0;
  /** The turn at the top of the view and where it sits in the feed, while
   *  older ones draw and load above it (WebKit does not keep it there). */
  private still: { e: Element; at: number } | null = null;
  private stillTimer = 0;
  /** Drawing older units: nothing in them is new to the person. */
  private filling = false;
  /** When the person last typed or scrolled here, and since when a fill waits on it. */
  private handsAt = 0;
  private waitFrom = 0;
  private observedOut = new WeakSet<HTMLElement>();
  /** Folds the person opened (thinking, tool cards), by key. */
  private opened = new Set<string>();
  /** Each chat's unsent draft and open folds, kept while another pane shows. */
  private drafts = new Map<string, string>();
  /** The earlier prompt ↑ put in the box, or null. */
  private recall: Recall | null = null;
  private folds = new Map<string, Set<string>>();
  /** A Resume is under way: its button waits. */
  private resuming = false;
  /** A question card's picks so far, by request id, then question. */
  private picks = new Map<string, Record<string, string[]>>();
  /** What this page answered each card with, for the card to say. */
  private answeredWith = new Map<string, string>();
  /** What is typed in an open Deny or Other box, kept across redraws. */
  private typed = new Map<string, string>();
  /** The permission card whose Deny asks for a reason now. */
  private denying = "";
  /** Fold what allows more than this once into one row (the phone's page). */
  foldLasting = false;
  /** The request whose folded choices were opened. */
  private unfolded = "";
  /** The placeholder a waiting card last put in the box. */
  private cardPh = "";
  /** A question card's Other box that is open, as "request id\nquestion". */
  private other = "";
  /** The option whose preview a question card shows, by request id. */
  private previewOf = new Map<string, string>();
  /** Raw views the person opened, by entry key. */
  private raw = new Set<string>();
  /** The slash menu: what it lists and which one is picked. */
  private slash: { items: SlashItem[]; at: number } | null = null;
  private slashEl = el("div", "chat-slash");
  private pills = el("div", "chat-pills");
  /** Remote Control's popover, while open. */
  private remotePop: HTMLElement | null = null;
  private stopBtn = el("button", "chat-stop");
  /** Entries and state to redraw on the next frame. */
  private dirty = new Set<string>();
  private dirtyState = false;
  /** What Claude does as the status row last drew it (seaSig). */
  private busy = "";
  /** The sea behind the status row, its words and its cat; and the chat it
   *  last followed. */
  private sea = new ChatSea();
  private seaFor = "";
  /** The status row's right slot: the gauges. */
  private gaugesEl = el("span", "chat-gauges");
  /** Asleep's line, its own beside the sea's words (hidden while awake). */
  /** Compact, by the context ring: kept across draws so a press lands. */
  private compactEl = el("span", "chat-compact");
  private compactW = el("span", "chat-compact-w");
  private cacheClock: CacheClock | null = null;
  private cacheTimer = 0;
  /** Each open Other form, and what takes a file dropped on it. */
  private fileDrops = new WeakMap<Element, (paths: string[]) => void>();
  /** Files attached to a typed answer, by its card and question. */
  private answerFiles = new Map<string, string[]>();
  private sleepS = el("span", "chat-asleep");
  private sleepW = el("span");
  private frame = 0;
  /** A streaming reply drawn in place: its finished text and how many of
   *  the node's children draw it; the rest draw the block still coming. */
  private streamed = new WeakMap<HTMLElement, { text: string; n: number }>();
  /** Maps a decorate() wrapper back to the entry node inside it. */
  private inner = new WeakMap<HTMLElement, HTMLElement>();
  /** Per-node slot refs so entries patch in place instead of swapping. */
  private toolSlots = new WeakMap<HTMLElement, ToolSlots>();
  private denySlots = new WeakMap<HTMLElement, DenySlots>();
  private thinkSlots = new WeakMap<HTMLElement, ThinkSlots>();
  private cardSlots = new WeakMap<HTMLElement, CardSlots>();
  /** A redraw held back by REDRAW_MS, and when each entry last drew. */
  private later = 0;
  private drawnAt = new Map<string, number>();
  private retry = 0;
  /** The chats with a send on its way: one waiting on its relay holds up its
   *  own next send, not another chat's. */
  private sendingIn = new Set<string>();
  private get sending(): boolean {
    return this.sendingIn.has(this.surface);
  }
  /** Enter pressed before its chat was known, and the box as it was: sent
   *  once it is (sendHeld), unless the box or the chat has changed since. */
  private sendLater: { surface: string; text: string; cmd: boolean } | null = null;
  /** The feed follows its end: true until the person scrolls up, and
   *  again once they scroll back down, press Latest or send. */
  private pinned = true;
  /** Feed scroll position as last seen, and active touch Y for upward drag. */
  private lastScrollTop = 0;
  private touchY: number | null = null;
  /** Entries drawn since the person scrolled up: Latest's count. */
  private unseen = 0;
  private latest = el("button", "chat-latest");
  /** Where a press in the feed went down: its entry is not swapped for a
   *  redraw until the press ends, so its click lands. */
  private pressed: Node | null = null;
  /** Something resized the feed or an entry outside a flush (the History
   *  list, the composer growing, a fold, a visual frame): stay at the end. */
  private sizes = new ResizeObserver(() => {
    if (this.pinned && this.holdTo === null) this.stickToEnd();
    else this.holdStill();
  });
  /** The feed's end keeps room for what floats over it, all but Latest
   *  (which shows only away from the end). */
  private floatSizes = new ResizeObserver(() => {
    let h = 0;
    for (const e of this.floatEl.children) if (e !== this.latest) h += (e as HTMLElement).offsetHeight && (e as HTMLElement).offsetHeight + 6;
    // Next frame: padding set here would resize the feed inside this pass.
    requestAnimationFrame(() => {
      this.feed.style.setProperty("--chat-float-h", `${h}px`);
      if (this.pinned && this.holdTo === null) this.stickToEnd();
    });
  });
  /** Tracks whether a capped pinned card overflows vertically. */
  private pinSizes = new ResizeObserver(() => this.syncPinOverflow());
  /** a chat pane's turn extras, through the seam. */
  private ext: ChatExt;
  /** The lanes blocks the agents of one message draw as (chat_lanes.ts),
   *  each by its block key, and the block each spawn call sits in. */
  private lanes: LanesView;
  private laneEls = new Map<string, HTMLElement>();
  private laneOf = new Map<string, HTMLElement>();
  private lanePending = "";

  constructor() {
    if (!reset) reset = invoke("chat_reset").then(() => {}, () => {});
    void loadRefSites();
    refCards(this.el);
    this.feed.setAttribute("role", "log");
    this.feed.setAttribute("aria-label", "Chat");
    this.feed.tabIndex = 0;
    this.setPinHidden(true);
    this.gone.hidden = true;
    this.old.hidden = true;
    this.held.hidden = true;
    this.held.setAttribute("role", "status");
    this.statusEl.setAttribute("aria-live", "polite");
    this.sleepS.hidden = true;
    const compactBtn = el("button", "chat-compact-b", "Compact");
    compactBtn.type = "button";
    compactBtn.addEventListener("click", () => {
      this.setCompactHidden(true);
      void this.say(this.surface, "/compact").catch((e) => this.onNote(String(e)));
    });
    this.setCompactHidden(true);
    this.compactEl.append(this.compactW, compactBtn);
    // A turn can run whole while the window is hidden and draws nothing.
    onShown(() => {
      if (this.cacheTimer) void this.readCache();
    });
    this.statusEl.append(this.sleepS, this.sea.lead, this.compactEl, this.gaugesEl);
    const seabox = el("div", "chat-seabox");
    seabox.append(this.sea.el, this.statusEl, this.sea.cat.el);
    this.ext = chatTurns({
      chat: () => this.c,
      surface: () => this.surface,
      box: this.box,
      idleSay: () => this.idleSay(),
      redraw: (k) => this.redraw(k),
      dock: () => this.drawDock(),
      note: (m) => this.onNote(m),
      say: (surface, text) => this.say(surface, text),
      took: (surface, text) => this.tookFrom(surface, text),
      draft: (text) => this.draft(text),
      chartCard: (id, key) => this.chartCard(id, key),
      takeDrop: (x, y, paths) => this.takeDrop(x, y, paths),
      cmd: () => this.cmdMode,
    });
    this.shell = new ShellPart(
      {
        surface: () => this.surface,
        cwd: () => this.cwd,
        chat: () => this.c,
        redraw: (k) => this.redraw(k),
        touch: (k) => this.touch(k),
        draft: (t) => this.draft(t),
        edit: (cmd) => this.command(cmd),
        note: (m) => this.onNote(m),
        openShell: () => this.onShell(),
      },
      this.el,
    );
    this.aside = new AsidePart({
      surface: () => this.surface,
      cwd: () => this.cwd,
      chat: () => this.c,
      redraw: (k) => this.redraw(k),
      touch: (k) => this.touch(k),
      draft: (t) => this.draft(t),
      note: (m) => this.onNote(m),
      md: (box, text) => mdInto(box, text),
    });
    this.cmdBtn.type = "button";
    this.cmdBtn.addEventListener("mousedown", (e) => e.preventDefault());
    this.cmdBtn.addEventListener("click", () => {
      this.setCmd(!this.cmdMode);
      this.box.focus();
    });
    this.promptEng = new PromptEngineerControl({
      box: this.box,
      surface: () => this.surface,
      cwd: () => this.cwd,
      isOff: () => this.c.gone || !this.surface,
      isCmdMode: () => this.cmdMode,
      note: (m) => this.onNote(m),
      onDraftChanged: () => {
        this.drawSend();
        this.grow();
        this.drawSlash();
        this.drawHint();
      },
    });
    this.selMenu = new ChatSelectionMenu({
      feed: this.feed,
      canQuote: () => !this.box.disabled && this.box.offsetParent !== null,
      quote: (text) => this.draft(text),
    });
    this.lanes = new LanesView({
      item: (it) => this.item(it),
      update: (was, it) => this.updateNode(was, it),
      opener: (t) => this.ext.agentTab?.(t, this.c) ?? null,
      resized: () => {
        if (this.pinned) this.stickToEnd();
      },
    });
    const form = el("form", "chat-compose");
    this.box.rows = 1;
    this.box.placeholder = "Message Claude";
    this.box.setAttribute("aria-label", "Message Claude");
    this.box.addEventListener("chips", () => this.drawSend());
    this.box.addEventListener("input", (e) => {
      // A leading `!` that did not arrive as a keypress (paste, IME) still
      // turns command mode on, and stays out of the command. A `!` typed
      // before existing text is left alone.
      const t = (e as InputEvent).inputType;
      if (!this.cmdMode && !this.box.disabled && (t === "insertFromPaste" || t === "insertCompositionText") && /^!\s*\S/.test(this.box.value)) {
        const rest = this.box.value.replace(/^!\s*/, "");
        this.setCmd(true);
        this.box.value = rest;
      }
      this.drawSend();
      this.grow();
      this.drawSlash();
      this.drawHint();
    });
    this.box.addEventListener("keydown", (e) => {
      if (this.cmdKey(e)) return;
      if (this.ext.key?.(e)) return;
      if (this.slashKey(e)) {
        this.drawHint();
        return;
      }
      if (this.recallKey(e)) return;
      // An empty box: Enter submits a pick-any card once it is answered.
      if (e.key === "Enter" && !e.shiftKey && !e.altKey && !e.metaKey && !e.ctrlKey && !e.isComposing && !this.box.value && !this.ext.attachments?.() && !this.pinEl.hidden) {
        const go = this.pinEl.querySelector<HTMLButtonElement>('[data-k="submit"]:not(:disabled)');
        if (go) {
          e.preventDefault();
          go.click();
          return;
        }
      }
      const what = composerKey(e, this.box.value);
      if (what === "send") {
        e.preventDefault();
        void this.send();
      } else if (what === "blur") {
        e.preventDefault();
        // Still loading: no turn on screen to stop, and nothing to leave.
        if (this.holdTo !== null) return;
        // While a turn runs Escape stops it; otherwise the first Escape
        // leaves the box and the next is the Dock's (it hides the window),
        // as in the terminal.
        if (this.c.running) void this.interrupt();
        else this.box.blur();
      }
    });
    this.box.addEventListener("focus", () => this.drawHint());
    this.box.addEventListener("blur", () => {
      this.slash = null;
      this.drawSlash();
      this.drawHint();
    });
    // Number keys answer the oldest waiting card, from anywhere in the chat
    // but a box with text in it; Escape in the feed stops a running turn.
    this.el.addEventListener("keydown", (e) => {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
      // A chat still loading may hold a card or a turn nobody has seen yet.
      if (this.holdTo !== null) return;
      const tgt = e.target as HTMLElement;
      const typing = tgt instanceof HTMLInputElement || tgt instanceof HTMLSelectElement || (tgt instanceof HTMLTextAreaElement && (tgt !== this.box || this.box.value !== "" || this.cmdMode));
      if (/^[1-9]$/.test(e.key) && !typing && this.numberKey(Number(e.key))) e.preventDefault();
      // A band Button's hotkey: a digit from anywhere a waiting card does not
      // take it, a letter while the band holds the focus (as on the terminal).
      else if (!typing && /^[0-9a-z]$/i.test(e.key) && (/^[0-9]$/.test(e.key) || this.bandEl.contains(tgt)) && this.bandKey(e.key)) e.preventDefault();
      else if (e.key === "Escape" && tgt !== this.box && !(tgt instanceof HTMLInputElement) && this.c.running) {
        e.preventDefault();
        void this.interrupt();
      }
    });
    this.slashEl.hidden = true;
    this.slashEl.setAttribute("role", "listbox");
    this.slashEl.setAttribute("aria-label", "Commands and skills");
    this.stopBtn.type = "button";
    this.stopBtn.append(icon("M3.5 3.5h5v5h-5z"), document.createTextNode("Stop"));
    this.stopBtn.title = "Stop this turn (Esc)";
    this.stopBtn.addEventListener("click", () => void this.interrupt());
    this.sendBtn.type = "submit";
    this.sendBtn.append(icon("M6 10V2.5M2.5 6 6 2.5 9.5 6"));
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.send();
    });
    const row = el("div", "chat-compose-row");
    row.append(this.cmdBtn, this.box, ...this.promptEng.nodes(), this.stopBtn, this.sendBtn);
    const foot = el("div", "chat-compose-foot");
    foot.append(this.pills, this.hint);
    form.append(this.slashEl, row, foot);
    this.latest.type = "button";
    this.latest.hidden = true;
    this.latest.addEventListener("click", () => this.toEnd());
    this.qToggle.type = "button";
    this.qToggle.hidden = true;
    this.qToggle.setAttribute("aria-controls", "chat-queue");
    this.queueEl.id = "chat-queue";
    this.qToggle.addEventListener("click", () => {
      if (!this.queueHidden.delete(this.surface)) this.queueHidden.add(this.surface);
      this.drawDock();
    });
    this.floatEl.append(this.latest, this.gone, this.old, this.extDock, this.qToggle, this.held, this.queueEl);
    this.syncFloatHidden();
    this.setBandHidden(true);
    this.bandEl.setAttribute("role", "region");
    this.bandEl.setAttribute("aria-live", "polite");
    this.dock.append(this.floatEl, this.pinEl, this.bandEl, seabox, form, this.plugsEl);
    this.find = new ChatSearch({
      el: this.el,
      feed: this.feed,
      docs: () => this.docs(),
      nodeOf: (key) => this.nodes.get(key) ?? null,
      anchorOf: (d) => this.anchorOf(d),
      reveal: (d) => this.revealEntry(d),
      whole: () => this.whole(),
      unpin: () => this.unpin(),
      jumped: () => this.jumped(),
      focus: () => this.focus(),
      outline: () => this.wp.toggleOutline(),
    });
    this.wp = new ChatWaypoints({
      el: this.el,
      feed: this.feed,
      row: this.feedRow,
      box: this.box,
      docs: () => this.docs(),
      nodeOf: (key) => this.nodes.get(key) ?? null,
      anchorOf: (r) => this.anchorOf(r),
      reveal: (r) => this.revealEntry(r),
      whole: () => this.whole(),
      unpin: () => this.unpin(),
      jumped: () => this.jumped(),
      session: () => this.session(),
      waiting: () => new Set([...this.c.pending.values()].map((ev) => `tool:${ev.tool_use_id ?? ""}`)),
    });
    this.feedRow.prepend(this.feed);
    this.wp.rail.append(this.find.ticks);
    this.el.append(this.top, this.find.el, this.feedRow, this.dock, ...this.selMenu.nodes());
    this.feed.addEventListener("scroll", () => {
      if (this.holdTo !== null) return;
      const f = this.feed;
      const next = nextPinned({
        pinned: this.pinned,
        prevTop: this.lastScrollTop,
        top: f.scrollTop,
        client: f.clientHeight,
        height: f.scrollHeight,
      });
      // Not a scroll of ours, which says where it went.
      if (Math.abs(f.scrollTop - this.lastScrollTop) > 1) this.handsAt = performance.now();
      this.lastScrollTop = f.scrollTop;
      if (this.still) this.markStill(this.pinned);
      if (next !== this.pinned || (next && this.unseen)) {
        this.pinned = next;
        if (this.pinned) this.unseen = 0;
        this.drawLatest();
      }
    }, { passive: true });
    // Unpin at once on upward wheel or touch intent, before a flush or
    // ResizeObserver can snap scrollTop back and kill trackpad momentum.
    this.feed.addEventListener("wheel", (e) => {
      const f = this.feed;
      if (f.scrollHeight <= f.clientHeight + 1 || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
      if (e.deltaY < 0 && this.pinned && !innerHandlesScroll(e.target, f, -1)) {
        this.unpin();
      } else if (e.deltaY > 0 && !this.pinned && !innerHandlesScroll(e.target, f, 1)) {
        const gap = f.scrollHeight - (f.scrollTop + f.clientHeight);
        if (gap <= REPIN_GAP) {
          this.pinned = true;
          this.unseen = 0;
          this.drawLatest();
        }
      }
    }, { passive: true });
    this.feed.addEventListener("touchstart", (e) => {
      this.touchY = e.touches[0]?.clientY ?? null;
    }, { passive: true });
    this.feed.addEventListener("touchmove", (e) => {
      const y = e.touches[0]?.clientY;
      if (y === undefined) return;
      if (this.touchY === null || y < this.touchY) {
        this.touchY = y;
      } else if (y > this.touchY + 2 && this.pinned && this.feed.scrollHeight > this.feed.clientHeight + 1 && !innerHandlesScroll(e.target, this.feed, -1)) {
        this.unpin();
        this.touchY = y;
      }
    }, { passive: true });
    for (const end of ["touchend", "touchcancel"]) this.feed.addEventListener(end, () => (this.touchY = null), { passive: true });
    for (const t of ["keydown", "wheel", "touchmove"]) this.el.addEventListener(t, () => (this.handsAt = performance.now()), { capture: true, passive: true });
    this.feed.addEventListener("keydown", (e) => {
      // To the chat's start, not to the first turn drawn so far.
      const up = e.key === "Home" || (e.key === "ArrowUp" && e.metaKey);
      if (up && this.from && !e.defaultPrevented && !(e.target as Element).matches("input, textarea, select") && !innerHandlesScroll(e.target, this.feed, -1)) {
        e.preventDefault();
        this.whole();
        this.unpin();
        this.feed.scrollTop = 0;
        this.jumped();
        return;
      }
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || !this.pinned) return;
      const t = e.target;
      if (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement) return;
      if ((e.key === "ArrowUp" || e.key === "PageUp" || e.key === "Home") && this.feed.scrollHeight > this.feed.clientHeight + 1 && !innerHandlesScroll(t, this.feed, -1)) {
        this.unpin();
      }
    });
    this.feed.addEventListener("pointerdown", (e) => (this.pressed = e.target as Node));
    // Cleared after the click the press makes has run.
    for (const end of ["pointerup", "pointercancel"]) window.addEventListener(end, () => setTimeout(() => (this.pressed = null)));
    this.sizes.observe(this.feed);
    this.pinSizes.observe(this.pinEl);
    this.floatSizes.observe(this.floatEl);
    this.drawDock();
  }

  /** Stop auto-following the feed's end without waiting for the scroll event. */
  private unpin(): void {
    if (!this.pinned) return;
    this.pinned = false;
    this.jumped();
    this.drawLatest();
  }

  /** What an empty box invites: the Bosun's own chat names the Bosun. */
  idleSay(): string {
    return this.el.closest(".bosun-host") ? "Message the Bosun" : "Message Claude";
  }

  /** Scroll the feed to its end without redundant scrollTop commits. */
  private stickToEnd(): void {
    const f = this.feed;
    const target = Math.max(0, f.scrollHeight - f.clientHeight);
    if (Math.abs(target - f.scrollTop) <= 1) {
      this.lastScrollTop = f.scrollTop;
      return;
    }
    f.scrollTop = target;
    this.lastScrollTop = f.scrollTop;
  }

  /** Back to the feed's end, following it again. */
  private toEnd(): void {
    this.pinned = true;
    this.unseen = 0;
    this.stickToEnd();
    this.drawLatest();
  }

  /** Search's docs, kept until the chat draws again (flush bumps docGen) or
   *  another chat is shown: search and the waypoints share one copy. */
  private docs(): Searchable {
    const m = this.docMemo;
    if (m && m.gen === this.docGen && m.c === this.c) return m.s;
    const s = searchable(this.units());
    this.docMemo = { gen: this.docGen, c: this.c, s };
    return s;
  }

  /** The feed's turns, grouped as flush draws them. */
  private units() {
    return groupTurns(this.c.items, {
      breaks: this.c.turnBreaks,
      keepOut: (it) => this.keepOut(it),
      outCard: (it) => this.hasOutCard(it),
    });
  }

  /** Where search doc `d` is on the page now: its node, or the lanes block
   *  that draws it, else its turn's
   *  fold (closed, so the node is not drawn), else its turn. */
  private anchorOf(d: Ref): HTMLElement | null {
    const on = (n: HTMLElement | null | undefined) => (n && n.isConnected && this.feed.contains(n) ? n : null);
    return on(this.nodes.get(d.target)) ?? on(this.laneOf.get(d.target)) ?? (d.act ? on(this.actEls.get(d.act)) : null) ?? on(this.turnEls.get(d.turn)) ?? null;
  }

  /** Open the folds search doc `d` sits in, the way a click opens them (so
   *  they stay open), and resolve to its node once drawn. */
  private async revealEntry(d: Ref): Promise<HTMLElement | null> {
    if (!this.anchorOf(d)) this.whole();
    const opened = (f: HTMLDetailsElement) =>
      new Promise<void>((res) => {
        f.addEventListener("toggle", () => res(), { once: true });
        f.open = true;
        setTimeout(res, 150);
      });
    if (d.act) {
      const act = this.actEls.get(d.act);
      if (act instanceof HTMLDetailsElement && !act.open) {
        this.opened.add(`act:${d.act}`);
        await opened(act);
      }
    }
    // A folded /btw aside opens for its answer.
    this.aside.unfold(d.target);
    const node = this.nodes.get(d.target);
    const fold = node instanceof HTMLDetailsElement ? node : node?.querySelector<HTMLDetailsElement>(":scope > details");
    if (fold && !fold.open) {
      this.opened.add(d.target);
      await opened(fold);
    }
    return this.anchorOf(d);
  }

  private drawLatest(): void {
    this.latest.hidden = this.pinned;
    this.syncFloatHidden();
    this.latest.textContent = this.unseen ? `↓ ${this.unseen} new` : "↓ Latest";
    this.latest.title = "Jump to the latest message";
  }

  /** The chat's entries, as drawn now. */
  items(): Item[] {
    return this.c.items;
  }

  /** The session this chat runs, once its relay said (else ""). */
  session(): string {
    return this.c.session ?? "";
  }

  /** Show chat pane `surface` (its folder `cwd`, for a Resume). */
  show(surface: string, cwd: string): void {
    if (cwd !== this.cwd) setRefRepo(this.el, cwd);
    this.cwd = cwd;
    if (surface === this.surface) return;
    const ghost = this.takeGhost();
    this.stop(true);
    this.ghost = ghost;
    this.hold();
    this.surface = surface;
    this.box.value = this.drafts.get(surface) ?? "";
    this.recall = null;
    this.setCmd(this.cmdModes.get(surface) ?? false);
    this.ext.swapped?.();
    this.opened = this.folds.get(surface) ?? new Set();
    this.docGen++;
    this.find.swapped();
    this.wp.swapped();
    this.grow();
    this.attach();
  }

  /** Let go of the shown chat; `swapping` when show takes another next. */
  stop(swapping = false): void {
    this.gen++;
    this.detach();
    clearInterval(this.cacheTimer);
    this.cacheTimer = 0;
    this.cacheClock = null;
    this.setCompactHidden(true);
    this.el.classList.remove("has-quiz");
    clearTimeout(this.retry);
    cancelAnimationFrame(this.frame);
    this.frame = 0;
    clearTimeout(this.later);
    this.later = 0;
    this.filled();
    this.letMove();
    this.drawnAt.clear();
    this.c = fresh();
    this.nodes.clear();
    this.turnEls.clear();
    this.laneEls.clear();
    this.laneOf.clear();
    this.lanes.keep(new Set());
    this.actEls.clear();
    this.actData.clear();
    this.actSigs.clear();
    this.itemTurn.clear();
    this.itemInAct.clear();
    this.wasRunning = false;
    this.wasStatus = "";
    this.liveTurn = "";
    this.observedOut = new WeakSet();
    // What the person had going in this chat waits for its return.
    if (this.surface) {
      if (this.box.value) this.drafts.set(this.surface, this.box.value);
      else this.drafts.delete(this.surface);
      this.folds.set(this.surface, this.opened);
      this.cmdModes.set(this.surface, this.cmdMode);
    }
    this.shell.closeMenu();
    this.selMenu.close();
    this.surface = "";
    this.opened = new Set();
    this.resuming = false;
    this.picks.clear();
    this.answeredWith.clear();
    this.typed.clear();
    this.denying = "";
    this.other = "";
    this.previewOf.clear();
    this.raw.clear();
    this.slash = null;
    this.drawSlash();
    this.dirty.clear();
    this.pinId = "";
    this.pinSig = "";
    if (!swapping) {
      this.setPinHidden(true);
      this.pinEl.replaceChildren();
      this.dropLoader();
    }
    this.feed.replaceChildren();
    this.dropGhost();
    this.unhold();
    this.sizes.disconnect();
    this.sizes.observe(this.feed);
    this.pressed = null;
    this.touchY = null;
    this.lastScrollTop = 0;
    this.pinned = true;
    this.unseen = 0;
    this.drawLatest();
    this.box.value = "";
    // Another chat swapping in: hold() covers the dock and the phase rail,
    // and reveal() draws them for it.
    if (!swapping) {
      this.drawDock();
      this.onState(this.c, this.surface);
    }
  }

  /** Whether a chat swapping in is still held hidden. */
  holding(): boolean {
    return this.holdTo !== null;
  }

  focus(): void {
    // On a phone the box brings the keyboard up: only the person's tap does.
    if (!this.box.disabled && transport().kind !== "phone") this.box.focus();
    else this.feed.focus();
  }

  /** Whether keys are in this chat. */
  has(e: Element | null): boolean {
    return !!e && this.el.contains(e);
  }

  private detach(): void {
    if (this.id !== null) void invoke("chat_detach", { id: this.id }).catch(() => {});
    this.id = null;
  }

  /** The outgoing chat's entries, moved (not copied) into a frozen layer
   *  over the feed at the same scroll, so the swap crossfades instead of
   *  blanking. A ghost still waiting (a second swap before the first chat
   *  showed) is kept: it is the last chat that was whole on screen. */
  private takeGhost(): HTMLElement | null {
    const kept = this.ghost;
    this.ghost = null;
    if (kept && !kept.classList.contains("leaving")) return kept;
    kept?.remove();
    const f = this.feed;
    if (this.holdTo !== null || !f.isConnected || !f.firstChild || !f.offsetWidth || !f.offsetHeight) return null;
    const g = el("div", "chat-feed chat-feed-ghost");
    g.setAttribute("aria-hidden", "true");
    g.inert = true;
    // Only the entries on screen: laying a long chat out again to fade it
    // costs as much as drawing one.
    const box = f.getBoundingClientRect();
    const kids = [...f.children] as HTMLElement[];
    let lo = 0;
    for (let hi = kids.length - 1; lo < hi; ) {
      const mid = (lo + hi) >> 1;
      if (kids[mid].getBoundingClientRect().bottom <= box.top) lo = mid + 1;
      else hi = mid;
    }
    let end = lo + 1;
    while (end < kids.length && kids[end].getBoundingClientRect().top < box.bottom) end++;
    // An empty turn stands for those above, so the first one shown keeps its
    // divider, and puts it where it was.
    const above = el("div", "chat-turn");
    above.style.marginTop = `${kids[lo].getBoundingClientRect().top - box.top - (parseFloat(getComputedStyle(f).rowGap) || 0)}px`;
    Object.assign(g.style, {
      left: "0", right: `${f.offsetWidth - f.clientWidth}px`, top: `${f.offsetTop}px`, height: `${f.offsetHeight}px`, paddingTop: "0",
    });
    g.append(above, ...kids.slice(lo, end));
    f.after(g);
    return g;
  }

  private dropGhost(): void {
    this.ghost?.remove();
    this.ghost = null;
  }

  /** Hide the feed until the chat being attached has replayed. */
  private hold(): void {
    this.holdTo = -2;
    this.feed.classList.add("loading");
    this.cover();
    clearTimeout(this.holdTimer);
    this.holdTimer = window.setTimeout(() => this.reveal(), SWAP_HOLD_MS);
    if (!this.loader) {
      clearTimeout(this.loaderTimer);
      this.loaderTimer = window.setTimeout(() => this.showLoader(), LOADER_DELAY_MS);
    }
  }

  /** Take the outgoing chat out of the dock: its cards, notices and queue go,
   *  its status, plugin lines and phase rail fade (chat.css, .swapping) but
   *  keep their room, and Stop and the pills are off. The box stays, with the
   *  new chat's draft. */
  private cover(): void {
    const on = document.activeElement;
    const lost = on !== this.box && [this.pinEl, this.floatEl, this.bandEl, this.pills, this.stopBtn].some((e) => e.contains(on));
    this.sendLater = null;
    this.el.classList.add("swapping");
    this.setPinHidden(true);
    this.pinEl.replaceChildren();
    for (const e of [this.gone, this.old, this.extDock, this.qToggle, this.held, this.queueEl]) e.hidden = true;
    this.setBandHidden(true);
    this.syncFloatHidden();
    this.bandEl.replaceChildren();
    this.bandSig = "";
    this.remotePop?.remove();
    this.remotePop = null;
    this.pillSig = "";
    this.pills.inert = true;
    this.stopBtn.disabled = true;
    this.box.disabled = false;
    this.sendBtn.disabled = false;
    if (lost) this.box.focus();
  }

  private uncover(): void {
    this.el.classList.remove("swapping");
    this.pills.inert = false;
    this.stopBtn.disabled = false;
  }

  /** The swap is taking a while: the outgoing chat's ghost fades and a boat
   *  on the sea takes its place over the feed until the reveal. */
  private showLoader(): void {
    this.loaderTimer = 0;
    const f = this.feed;
    if (this.holdTo === null || this.loader || !f.isConnected) return;
    const box = el("div", "chat-loading");
    box.setAttribute("role", "status");
    Object.assign(box.style, { top: `${f.offsetTop}px`, height: `${f.offsetHeight}px` });
    const word = el("span", "chat-busy-w");
    word.setAttribute("aria-hidden", "true");
    word.style.setProperty("--sea", seaPhase());
    word.append(...seaLetters("Loading…"));
    const boat = boatSvg();
    boat.style.setProperty("--sea", seaPhase());
    const sea = el("span", "chat-busy");
    sea.append(boat, word, el("span", "chat-sr", "Loading the chat"));
    box.append(sea);
    f.after(box);
    this.loader = box;
    // In next frame, so its fade-in runs from transparent.
    requestAnimationFrame(() => box.classList.add("in"));
    const g = this.ghost;
    this.ghost = null;
    if (g) this.fadeOut(g);
  }

  /** Take the loader away: faded at a reveal, at once otherwise. */
  private dropLoader(fade = false): void {
    clearTimeout(this.loaderTimer);
    this.loaderTimer = 0;
    const b = this.loader;
    this.loader = null;
    if (!b) return;
    if (fade && !matchMedia("(prefers-reduced-motion: reduce)").matches) {
      b.classList.remove("in");
      window.setTimeout(() => b.remove(), SWAP_OUT_MS + 40);
    } else b.remove();
  }

  /** Fade an outgoing layer (a ghost) out, then remove it. */
  private fadeOut(g: HTMLElement): void {
    if (matchMedia("(prefers-reduced-motion: reduce)").matches) return g.remove();
    g.classList.add("leaving");
    window.setTimeout(() => g.remove(), SWAP_OUT_MS + 40);
  }

  private unhold(): void {
    this.holdTo = null;
    clearTimeout(this.holdTimer);
    this.holdTimer = 0;
    this.uncover();
    this.feed.classList.remove("loading");
  }

  /** Show the held feed, once what has arrived is drawn in one pass, and
   *  fade the ghost out over it. */
  private reveal(): void {
    if (this.holdTo === null) return;
    if (this.frame) {
      cancelAnimationFrame(this.frame);
      this.frame = 0;
    }
    clearTimeout(this.holdTimer);
    this.holdTimer = 0;
    // Build the replayed feed in one pass while still hidden (opacity: 0),
    // with holdTo non-null so REDRAW_MS throttling, ResizeObserver and scroll
    // listeners stay quiet until the final position is committed.
    if (this.dirty.size || this.dirtyState) this.flush(true);
    // Short turns, or a tall window: enough to fill it and scroll.
    while (this.from && this.feed.scrollHeight < 2 * this.feed.clientHeight) this.flush(true, TAIL_TURNS);
    this.holdTo = null;
    this.uncover();
    // The dock and the rail redraw for this chat now, with it, then the feed
    // (which their heights move) goes to its end before fading in.
    this.dirtyState = false;
    this.drawDock();
    this.onState(this.c, this.surface);
    this.stickToEnd();
    this.drawLatest();
    this.feed.classList.remove("loading");
    this.dropLoader(true);
    const g = this.ghost;
    this.ghost = null;
    if (g) this.fadeOut(g);
    // Search and the waypoints may have read the chat while it was empty.
    this.docGen++;
    this.find.drawn(true);
    this.wp.drawn(true);
    this.fillSoon(FILL_AFTER_MS);
    this.sendHeld();
  }

  // ---- the turns before the newest ----

  /** Draw older units in a while, if any are left. */
  private fillSoon(ms = FILL_GAP_MS): void {
    if (!this.from || this.fillTimer || this.holdTo !== null) return;
    // What sits by the feed's full height (the waypoints, the find ticks)
    // and what reads it out wait for all of it.
    this.feedRow.classList.add("filling");
    if (!this.still) this.markStill();
    this.feed.setAttribute("aria-busy", "true");
    this.fillTimer = window.setTimeout(() => {
      this.fillTimer = 0;
      const now = performance.now();
      const f = this.feed;
      const quiet = now - this.handsAt >= FILL_QUIET_MS && !this.pressed;
      // Near the top of what is drawn, the person is waiting for more.
      const wanted = !this.pinned && f.scrollTop < f.clientHeight;
      if (!quiet && !wanted) {
        this.waitFrom ||= now;
        if (now - this.waitFrom < FILL_WAIT_MS) return this.fillSoon(FILL_QUIET_MS);
      }
      this.waitFrom = 0;
      this.drawOlder(this.fillSize);
      const took = performance.now() - now;
      this.fillSize = Math.max(FILL_MIN, Math.min(40, Math.round((this.fillSize * FILL_MS) / Math.max(1, took))));
      this.fillSoon();
    }, ms);
  }

  /** Draw `n` more units above the ones drawn, with what is on screen kept
   *  where it is. */
  private drawOlder(n: number): void {
    // What came meanwhile draws first, as new; this step's turns are not.
    if (this.frame) {
      cancelAnimationFrame(this.frame);
      this.flush();
    }
    this.holdStill();
    const f = this.feed;
    const first = f.firstElementChild;
    // Its foot: its head may gain a divider from the turn now above it.
    const was = this.pinned ? 0 : first?.getBoundingClientRect().bottom ?? 0;
    this.filling = true;
    this.flush(false, n);
    this.filling = false;
    // Pinned, flush took it to its end.
    if (!this.pinned && first?.isConnected) {
      // WebKit scrolls by whole pixels: what one step could not go, the next does.
      const to = f.scrollTop + first.getBoundingClientRect().bottom - was + this.slip;
      f.scrollTop = to;
      this.slip = Math.abs(to - f.scrollTop) < 1 ? to - f.scrollTop : 0;
      this.lastScrollTop = f.scrollTop;
    }
    this.markStill(true);
    if (this.from) return;
    this.filled();
    this.stillTimer = window.setTimeout(() => this.letMove(), FILL_STILL_MS);
    // Every entry has its place now.
    this.find.drawn(false);
    this.wp.drawn(true);
  }

  /** Where `e` sits in the feed, whatever the scroll. */
  private placeOf(e: Element): number {
    return e.getBoundingClientRect().top + this.feed.scrollTop;
  }

  /** Remember the turn at the top of the view, to hold it there. What grew
   *  since the last mark is made up for first, unless the mark is `stale`
   *  (the feed followed its end, or drew more, since). */
  private markStill(stale = false): void {
    if (!stale) this.holdStill();
    const f = this.feed;
    // Chromium's own hold would add to this one.
    f.style.setProperty("overflow-anchor", "none");
    const top = f.getBoundingClientRect().top;
    const kids = f.children;
    let lo = 0;
    for (let hi = kids.length - 1; lo < hi; ) {
      const mid = (lo + hi) >> 1;
      if (kids[mid].getBoundingClientRect().bottom <= top) lo = mid + 1;
      else hi = mid;
    }
    this.still = kids[lo] ? { e: kids[lo], at: this.placeOf(kids[lo]) } : null;
  }

  /** Something above the marked turn grew: go down by as much. */
  private holdStill(): void {
    const s = this.still;
    if (!s?.e.isConnected || this.pinned || this.holdTo !== null) return;
    const at = this.placeOf(s.e);
    if (Math.abs(at - s.at) < 1) return;
    this.feed.scrollTop += at - s.at;
    this.lastScrollTop = this.feed.scrollTop;
    s.at = at;
  }

  /** The feed was just scrolled to something: hold that from here. Said at
   *  once, since what draws before the scroll's own event would be made up
   *  for by the turn that was on screen before. */
  jumped(): void {
    if (this.still) this.markStill(true);
  }

  private letMove(): void {
    clearTimeout(this.stillTimer);
    this.stillTimer = 0;
    this.still = null;
    this.feed.style.removeProperty("overflow-anchor");
  }

  /** No unit is left to draw (or the chat is let go). */
  private filled(): void {
    clearTimeout(this.fillTimer);
    this.fillTimer = 0;
    this.from = "";
    this.fillSize = FILL_MIN;
    this.slip = 0;
    this.waitFrom = 0;
    this.feedRow.classList.remove("filling");
    this.feed.removeAttribute("aria-busy");
  }

  /** Draw every turn now: something needs one that may not be drawn yet. */
  whole(): void {
    if (this.from && this.holdTo === null) this.drawOlder(Infinity);
  }

  /** Whether what a send does cannot be told yet (is a turn running, does a
   *  card wait): the chat is still hidden, or shows with its relay unheard. */
  private unknown(): boolean {
    return this.holdTo !== null || (this.c.protocol === 0 && !this.c.gone);
  }

  /** Send what Enter was pressed on while the chat was unknown. */
  private sendHeld(): void {
    const l = this.sendLater;
    if (!l || this.unknown()) return;
    this.sendLater = null;
    if (l.surface === this.surface && l.text === this.box.value && l.cmd === this.cmdMode) void this.send();
  }

  /** Attach to the pane's relay: its kept events, then live ones. A relay
   *  that does not answer reads as gone. `look`: how this attach is looking for a relay that has not answered
   *  since show (a new chat's, still starting): "grace" first, saying
   *  nothing, then "quiet", with the chat reading as gone. */
  private attach(until = 0, look: "" | "grace" | "quiet" = ""): void {
    const g = ++this.gen;
    const surface = this.surface;
    const hear = (m: unknown) => g === this.gen && this.line(m);
    // A relay that went away and came back numbers from 0 again: all of it.
    const after = this.c.gone || this.c.last < 0 ? null : this.c.last;
    void (reset ?? Promise.resolve()).then(() => {
      if (g === this.gen) this.attachNow(g, surface, after, hear, until, look);
    });
  }

  private attachNow(g: number, surface: string, after: number | null, hear: (m: unknown) => void, until: number, look: "" | "grace" | "quiet"): void {
    stream<number>("chat_attach", { surfaceId: surface, after }, "onEvent", hear).then(
      (id) => {
        if (g !== this.gen) void invoke("chat_detach", { id }).catch(() => {});
        else this.id = id;
      },
      (e) => {
        if (g !== this.gen) return;
        // Waiting on a Resume, or on a new chat's relay: try again for a while.
        if (until && Date.now() < until) {
          this.retry = window.setTimeout(() => g === this.gen && this.attach(until, look), RETRY_MS);
          return;
        }
        if (look === "quiet") return;
        // Never heard from since show: a new session's relay may not listen
        // yet (the wizard marks the pane a chat before its relay starts).
        // Wait a moment before saying it stopped.
        if (!look && !until && this.c.protocol === 0) {
          this.retry = window.setTimeout(() => g === this.gen && this.attach(Date.now() + START_GRACE_MS, "grace"), RETRY_MS);
          return;
        }
        this.resuming = false;
        this.line({ op: "relay_gone" });
        if (until && !look) this.onNote(String(e));
        // Still nothing: the chat says it stopped, with Resume, and keeps
        // looking a while longer; its relay's hello clears that.
        if (look === "grace") this.retry = window.setTimeout(() => g === this.gen && this.attach(Date.now() + RETRY_FOR_MS, "quiet"), RETRY_MS);
      },
    );
  }

  private line(m: unknown): void {
    let l: Line;
    try {
      l = (typeof m === "string" ? JSON.parse(m) : m) as Line;
    } catch {
      return;
    }
    if (!l || typeof l !== "object") return;
    // The app sends lines that arrive together (a replay) as one array.
    if (Array.isArray(l)) {
      const g = this.gen;
      for (const x of l as unknown[]) if (g === this.gen) this.line(x);
      return;
    }
    if (l.op === "prompt_fill") {
      this.fill(typeof l.text === "string" ? l.text : "", typeof l.mode === "string" ? l.mode : "");
      return;
    }
    if (l.op === "relay_gone") this.id = null;
    if (l.op === "hello") this.resuming = false;
    const ch = apply(this.c, l);
    this.ext.line?.(l, this.c);
    for (const k of ch.items) this.dirty.add(k);
    if (ch.state) this.dirtyState = true;
    // While held (swapping in), accumulate replay events in the model without
    // intermediate DOM/layout flushes; reveal() builds the feed in one pass.
    if (this.holdTo !== null) {
      if (l.op === "hello") {
        this.holdTo = Math.max(-1, (l as Extract<Line, { op: "hello" }>).next_seq - 1);
        // The relay answered: give its replay time to arrive whole.
        if (this.c.last < this.holdTo) {
          clearTimeout(this.holdTimer);
          this.holdTimer = window.setTimeout(() => this.reveal(), SWAP_REPLAY_MS);
        }
      }
      if (l.op === "relay_gone" || (this.holdTo >= -1 && this.c.last >= this.holdTo)) this.reveal();
      return;
    }
    if ((this.dirty.size || this.dirtyState) && !this.frame) this.frame = requestAnimationFrame(() => this.flush());
    if (l.op === "hello" || l.op === "relay_gone") this.sendHeld();
  }

  /** Whether an entry stays outside a turn's folded activity row. */
  private keepOut(it: Item): boolean {
    return !!this.ext.standalone?.(it) || this.standalone(it) || isSpawn(it);
  }

  /** A lanes block, drawn or patched when one of its calls changed; its
   *  calls are drawn by it, not as entries of their own. */
  private syncLanes(e: LanesEntry, ready: Set<string>, now: number, turn: string): HTMLElement {
    const had = this.laneEls.get(e.key);
    let node = had;
    if (!node || e.tools.some((t) => ready.has(t.key) || this.laneOf.get(t.key) !== node)) {
      node = this.lanes.sync(e, this.c);
      if (!had) {
        if (!this.pinned && !this.filling) this.unseen++;
        this.sizes.observe(node);
      }
      this.laneEls.set(e.key, node);
    }
    for (const t of e.tools) {
      this.laneOf.set(t.key, node);
      this.itemTurn.set(t.key, turn);
      this.itemInAct.delete(t.key);
      if (ready.has(t.key)) this.drawnAt.set(t.key, now);
      const old = this.nodes.get(t.key);
      if (old) {
        this.sizes.unobserve(old);
        this.nodes.delete(t.key);
      }
    }
    return node;
  }

  /** Draw what changed since the last frame, keeping the feed at its end
   *  when it was there. `revealing` builds a held chat's feed in one pass
   *  before reveal() updates the dock, rail and scroll position. `older`
   *  draws that many more units before the first one drawn. */
  private flush(revealing = false, older = 0): void {
    this.frame = 0;
    const f = this.feed;
    // An entry already drawn redraws at most every REDRAW_MS: a long reply
    // streaming, or an open subagent card taking events, would otherwise
    // rebuild on every frame. Its last state is always drawn.
    const now = performance.now();
    let later = false;
    const ready = new Set<string>();
    for (const key of [...this.dirty]) {
      if (!this.c.index.has(key)) {
        this.dirty.delete(key);
        continue;
      }
      const was = this.nodes.get(key) ?? this.laneOf.get(key);
      const tk = this.itemTurn.get(key);
      const act = tk && this.itemInAct.has(key) ? this.actEls.get(tk) : undefined;
      const guard = was ?? act;
      const pressedIn = !!this.pressed && ((!!was && was.contains(this.pressed)) || (!!act && act.contains(this.pressed)));
      // A held feed (a chat swapping in) is not seen: no need to spare it.
      if ((guard && this.holdTo === null && now - (this.drawnAt.get(key) ?? 0) < REDRAW_MS) || pressedIn) {
        later = true;
        continue;
      }
      ready.add(key);
    }

    // A permission card coming, going or being swapped can put a lane on the person (or
    // take it off) without an event of its own: redraw the lanes.
    const waiting = [...this.c.pending.keys()].sort().join(" ");
    if (waiting !== this.lanePending) {
      this.lanePending = waiting;
      for (const k of this.laneOf.keys()) if (this.c.index.has(k)) ready.add(k);
    }

    // Do not gate on this.dirtyState: a deferred running-state change still
    // needs to apply on the retry frame after dirtyState was cleared.
    const runChanged = this.wasRunning !== this.c.running || this.wasStatus !== this.c.status;

    // Fast path: pure streaming text_delta updates to existing reply nodes
    // update in place without walking history or re-grouping turns.
    let fastDone = false;
    // Whether this frame drew any entry: the find bar searches again.
    const drewAny = ready.size > 0;
    if (!older && !runChanged && !this.liveTurn && ready.size > 0) {
      let allText = true;
      for (const key of ready) {
        const it = this.c.index.get(key)?.it;
        const was = this.nodes.get(key);
        if (!it || it.k !== "text" || !was || this.itemInAct.has(key) || !was.classList.contains("chat-msg-a")) {
          allText = false;
          break;
        }
      }
      if (allText) {
        fastDone = true;
        for (const key of ready) {
          const it = this.c.index.get(key)!.it as Extract<Item, { k: "text" }>;
          const was = this.nodes.get(key)!;
          if (!this.textInto(was, it)) {
            fastDone = false;
            break;
          }
          this.drawnAt.set(key, now);
          this.dirty.delete(key);
        }
      }
    }

    if (!fastDone && (ready.size || runChanged || older)) {
      let units = this.units();
      // An empty feed starts at the newest turns. An entry before the first
      // drawn is drawn as it stands when its turn comes, dirty or not.
      let from = this.from ? units.findIndex((u) => u.key === this.from) - older : f.firstChild ? 0 : units.length - TAIL_TURNS;
      from = Math.max(0, from);
      this.from = from ? units[from].key : "";
      if (from) units = units.slice(from);
      let lastTurn: Turn | null = null;
      for (let i = units.length - 1; i >= 0; i--) {
        if (units[i].k === "turn") {
          lastTurn = units[i] as Turn;
          break;
        }
      }
      // If the active turn's activity fold is being pressed right now, defer
      // the running-state update so the click lands.
      const lastAct = lastTurn ? this.actEls.get(lastTurn.key) : undefined;
      const deferRun = runChanged && !!lastAct && !!this.pressed && lastAct.contains(this.pressed);
      if (deferRun) later = true;
      else if (runChanged) {
        this.wasRunning = this.c.running;
        this.wasStatus = this.c.status;
      }

      let nextLive = "";
      const feedNodes: HTMLElement[] = [];
      for (const u of units) {
        if (u.k !== "turn") {
          const node = this.syncNode(u, ready, now, f);
          feedNodes.push(node);
          this.itemTurn.set(u.key, "");
          this.itemInAct.delete(u.key);
          continue;
        }
        let turnEl = this.turnEls.get(u.key);
        const turnNew = !turnEl;
        const turnTouched =
          turnNew ||
          (u.key === this.liveTurn && !(deferRun && u === lastTurn)) ||
          (runChanged && !deferRun && u === lastTurn) ||
          (!!u.user && ready.has(u.user.key)) ||
          u.body.some((x) => ready.has(x.k === "out" ? x.item.key : x.key)) ||
          u.activity.some((x) => ready.has(x.key));
        if (!turnEl) {
          turnEl = el("div", `chat-turn${u.user ? " has-user" : ""}`);
          this.turnEls.set(u.key, turnEl);
        }
        feedNodes.push(turnEl);
        if (!turnTouched) continue;
        turnEl.classList.toggle("has-user", !!u.user);

        // If a running subagent the person opened just finished and moved into
        // the activity fold, keep the activity fold open so it does not vanish.
        const actKey = `act:${u.key}`;
        for (const it of u.activity) {
          if (this.itemTurn.get(it.key) === u.key && !this.itemInAct.has(it.key) && this.opened.has(it.key)) {
            this.opened.add(actKey);
          }
        }

        const waitingCard = u.body.some((x) => x.k === "card" && x.state === "waiting");
        const turnRunning = u === lastTurn && this.c.running && !u.body.some((x) => x.k === "text" && !x.done);
        if (turnRunning) nextLive = u.key;
        const sum = activitySummary(u.activity, {
          skippedHook: (row) => refusedHook(this.c, row),
          turnRunning,
          status: this.c.status,
          retryWhy: this.c.retryWhy,
          waitingCard,
          body: u.body,
          outCardVisible: (t) => this.outCardVisible(t),
        });
        let actEl: HTMLElement | null = null;
        if (sum.visible) {
          actEl = this.syncActivity(u, sum, ready, now, turnEl);
        } else {
          const oldAct = this.actEls.get(u.key);
          if (oldAct) {
            this.sizes.unobserve(oldAct);
            this.actEls.delete(u.key);
            this.actData.delete(u.key);
            this.actSigs.delete(u.key);
          }
          for (const it of u.activity) {
            const old = this.nodes.get(it.key);
            if (old) {
              this.sizes.unobserve(old);
              this.nodes.delete(it.key);
            }
            if (ready.has(it.key)) this.drawnAt.set(it.key, now);
            this.itemTurn.set(it.key, u.key);
            this.itemInAct.add(it.key);
          }
        }

        const want: HTMLElement[] = [];
        if (u.user) {
          want.push(this.syncNode(u.user, ready, now, turnEl));
          this.itemTurn.set(u.user.key, u.key);
          this.itemInAct.delete(u.user.key);
        }
        // One message's Agent, Task and Workflow calls draw as one lanes
        // block, where the first of them sat.
        const lanesAt = new Map<string, LanesEntry>();
        const inLanes = new Set<string>();
        for (const b of blockBody(u.body)) {
          if (b.k !== "lanes") continue;
          lanesAt.set(b.tools[0].key, b);
          for (const t of b.tools) inLanes.add(t.key);
        }
        for (let i = 0; i < u.body.length; i++) {
          if (i === u.activityAt && actEl) want.push(actEl);
          const entry = u.body[i];
          if (entry.k === "tool" && inLanes.has(entry.key)) {
            const le = lanesAt.get(entry.key);
            if (le) want.push(this.syncLanes(le, ready, now, u.key));
            continue;
          }
          if (entry.k === "out") {
            const cardEl = this.outCard(entry.item);
            if (cardEl) {
              if (!this.observedOut.has(cardEl)) {
                this.observedOut.add(cardEl);
                this.sizes.observe(cardEl);
              }
              want.push(cardEl);
            }
          } else {
            want.push(this.syncNode(entry, ready, now, turnEl));
            this.itemTurn.set(entry.key, u.key);
            this.itemInAct.delete(entry.key);
          }
        }
        if (u.activityAt >= u.body.length && actEl) want.push(actEl);
        syncChildren(turnEl, want);
      }
      if (!deferRun) this.liveTurn = nextLive;
      syncChildren(f, feedNodes);
      if (this.laneEls.size) {
        const kept = this.lanes.prune();
        for (const [k, n] of this.laneEls) if (!kept.has(k)) {
          this.laneEls.delete(k);
          this.sizes.unobserve(n);
          for (const [t, m] of this.laneOf) if (m === n) this.laneOf.delete(t);
        }
      }
      for (const k of ready) this.dirty.delete(k);
    }

    if (later && !this.later) {
      this.later = window.setTimeout(() => {
        this.later = 0;
        if (!this.frame) this.frame = requestAnimationFrame(() => this.flush());
      }, REDRAW_MS);
    }
    if (revealing) return;
    this.fillSoon();
    // The status line's word and its sea follow the running tools, which a
    // tool call or result changes without changing the chat's state.
    const busy = this.seaSig();
    // A held chat's dock waits for the reveal too: its replay would flip it
    // through states (running, a note, a card) the person never needs.
    if (this.holdTo === null && (this.dirtyState || busy !== this.busy)) {
      this.dirtyState = false;
      this.drawDock();
    }
    if (this.pinned) this.stickToEnd();
    this.drawLatest();
    this.onState(this.c, this.surface);
    if (drewAny) this.docGen++;
    this.find.drawn(drewAny);
    this.wp.drawn(drewAny);
  }

  /** Draw or update one non-activity entry node, patching it in place when
   *  possible and preserving focus across fallback replacements. */
  private syncNode(it: Item, ready: Set<string>, now: number, parent: HTMLElement): HTMLElement {
    const was = this.nodes.get(it.key);
    if (was && !ready.has(it.key) && !this.itemInAct.has(it.key)) return was;
    const had = was?.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset?.k : undefined;
    const parentNode = was?.parentNode ?? null;
    const next = was?.nextSibling ?? null;
    const node = was ? this.updateNode(was, it) : this.item(it);
    if (!was) {
      if (!this.pinned && !this.filling) this.unseen++;
      this.sizes.observe(node);
    } else if (was !== node) {
      if (parentNode === parent) replaceEntry(was, node, parentNode, next);
      this.sizes.unobserve(was);
      this.sizes.observe(node);
    }
    if (had && !node.contains(document.activeElement)) [...node.querySelectorAll<HTMLElement>("[data-k]")].find((x) => x.dataset.k === had)?.focus();
    this.nodes.set(it.key, node);
    this.drawnAt.set(it.key, now);
    return node;
  }

  /** Create or update a turn's folded activity row in place. */
  private syncActivity(u: Turn, sum: ActivitySummary, ready: Set<string>, now: number, turnEl: HTMLElement): HTMLElement {
    const actKey = `act:${u.key}`;
    // Redacted/empty thinking alone needs no fold.
    if (sum.onlyThinking && sum.onlyThinkingItem) {
      const th = sum.onlyThinkingItem;
      if (!th.text.trim()) {
        const prev = this.actEls.get(u.key);
        const text = th.done ? "Thought, with no text kept" : "Thinking…";
        for (const it of u.activity) {
          this.itemTurn.set(it.key, u.key);
          this.itemInAct.add(it.key);
          if (ready.has(it.key)) this.drawnAt.set(it.key, now);
        }
        if (prev && prev.tagName === "P") {
          patchText(prev, text);
          return prev;
        }
        if (prev) this.sizes.unobserve(prev);
        const p = el("p", "chat-think-none", text);
        this.sizes.observe(p);
        this.actEls.set(u.key, p);
        this.actData.delete(u.key);
        this.actSigs.delete(u.key);
        return p;
      }
    }

    const prev = this.actEls.get(u.key);
    let d: HTMLDetailsElement;
    if (prev instanceof HTMLDetailsElement) {
      d = prev;
      // Sync programmatic opens (e.g. an opened subagent moving into this fold).
      if (this.opened.has(actKey) && !d.open) d.open = true;
    } else {
      if (prev) this.sizes.unobserve(prev);
      const det = el("details", "chat-act");
      const s = el("summary");
      det.append(s);
      det.open = this.opened.has(actKey);
      s.addEventListener("click", () => {
        if (det.open) this.opened.delete(actKey);
        else this.opened.add(actKey);
      });
      det.addEventListener("toggle", () => {
        if (det.open) {
          this.opened.add(actKey);
          // Auto-open failed steps so the person sees what broke in one click.
          const data = this.actData.get(u.key);
          if (data) {
            for (const it of data.items) {
              if (it.k === "tool" && (it.result?.error || it.task?.status === "failed")) this.opened.add(it.key);
            }
          }
          this.fillActivityBody(u.key, det);
        } else {
          this.opened.delete(actKey);
          this.clearActivityBody(u.key, det);
        }
      });
      this.sizes.observe(det);
      this.actEls.set(u.key, det);
      if (!this.pinned && !this.filling) this.unseen++;
      // Attach to turnEl now so moving an open subagent into det uses moveBefore
      // on a connected parent, keeping its inner scroll and selection intact.
      if (turnEl.isConnected) turnEl.append(det);
      d = det;
    }

    // Keep the fold open if a raw view inside it is open.
    if (u.activity.some((x) => this.raw.has(x.key)) && !d.open) {
      d.open = true;
      this.opened.add(actKey);
    }

    const prevOnly = this.actData.get(u.key)?.onlyThinking;
    this.actData.set(u.key, { items: u.activity, onlyThinking: sum.onlyThinking, thinkingItem: sum.onlyThinkingItem });
    d.classList.toggle("live", sum.running && !sum.waiting);
    d.classList.toggle("waiting", sum.waiting);
    d.classList.toggle("bad", sum.bad);
    d.classList.toggle("think-only", sum.onlyThinking);

    const sig = JSON.stringify([sum.head, sum.detail, sum.singleArg, sum.live, sum.statusWord, sum.waiting, sum.problem, sum.okNote, sum.running, sum.bad, sum.onlyThinking]);
    if (this.actSigs.get(u.key) !== sig) {
      this.actSigs.set(u.key, sig);
      const s = d.firstElementChild as HTMLElement;
      const parts: Node[] = [];
      if (sum.running) {
        const dot = el("span", "chat-act-dot");
        dot.setAttribute("aria-hidden", "true");
        parts.push(dot);
      }
      if (sum.onlyThinking) {
        parts.push(el("span", "chat-think-t", sum.head));
      } else {
        parts.push(el("span", "chat-act-head", sum.head));
        const sep = () => {
          const x = el("span", "chat-act-sep", "·");
          x.setAttribute("aria-hidden", "true");
          return x;
        };
        if (sum.running && sum.live?.arg) {
          parts.push(sep(), el("span", "chat-act-live", sum.live.label), el("code", "chat-act-arg", sum.live.arg));
        } else if (!sum.running && sum.singleArg) {
          parts.push(sep(), el("span", "chat-act-live", sum.detail), el("code", "chat-act-arg", sum.singleArg));
        } else if (sum.detail) {
          parts.push(sep(), el("span", "chat-act-detail", sum.detail));
        }
      }
      // For a streaming thinking-only row, head already says "Thinking…".
      const showStatus = sum.running && !(sum.onlyThinking && !sum.waiting);
      if (sum.problem || showStatus || sum.okNote) {
        const end = el("span", "chat-act-end");
        if (sum.problem) end.append(el("span", "chat-act-st bad", sum.problem));
        if (showStatus) end.append(el("span", `chat-act-st ${sum.waiting ? "wait" : "run"}`, sum.statusWord));
        else if (sum.okNote) end.append(el("span", "chat-act-st ok", sum.okNote));
        parts.push(end);
      }
      s.replaceChildren(...parts);
    }

    if (d.open) {
      if (prevOnly !== undefined && prevOnly !== sum.onlyThinking) this.clearActivityBody(u.key, d);
      this.fillActivityBody(u.key, d, ready, now);
    } else {
      for (const it of u.activity) {
        const old = this.nodes.get(it.key);
        if (old) {
          this.sizes.unobserve(old);
          this.nodes.delete(it.key);
        }
        if (ready.has(it.key)) this.drawnAt.set(it.key, now);
        this.itemTurn.set(it.key, u.key);
        this.itemInAct.add(it.key);
      }
    }
    return d;
  }

  /** Populate or reconcile an open activity fold's body. */
  private fillActivityBody(turnKey: string, d: HTMLDetailsElement, ready?: Set<string>, now = performance.now()): void {
    const data = this.actData.get(turnKey);
    if (!data) return;
    let body = d.querySelector<HTMLElement>(":scope > .chat-act-body");
    if (!body) {
      body = el("div", "chat-act-body");
      d.append(body);
    }
    if (data.onlyThinking && data.thinkingItem) {
      const th = data.thinkingItem;
      let tb = body.querySelector<HTMLElement>(":scope > .chat-think-body");
      if (!tb) {
        tb = el("div", "chat-think-body", th.text);
        body.replaceChildren(tb);
      } else patchText(tb, th.text);
      for (const it of data.items) {
        this.itemTurn.set(it.key, turnKey);
        this.itemInAct.add(it.key);
        if (ready?.has(it.key)) this.drawnAt.set(it.key, now);
      }
      return;
    }
    const hasRealContent = data.items.some((x) => x.k === "tool" || (x.k === "thinking" && (!x.done || !!x.text.trim())));
    const want: HTMLElement[] = [];
    for (const it of data.items) {
      if ((hasRealContent && isEmptyThinking(it)) || (it.k === "hooks" && hookGroups(it.chips, refusedHook(this.c, it)).length === 0)) {
        const old = this.nodes.get(it.key);
        if (old) {
          this.sizes.unobserve(old);
          this.nodes.delete(it.key);
        }
        this.itemTurn.set(it.key, turnKey);
        this.itemInAct.add(it.key);
        if (ready?.has(it.key)) this.drawnAt.set(it.key, now);
        continue;
      }
      const was = this.nodes.get(it.key);
      const mustDraw = !was || !body.contains(was) || !!ready?.has(it.key);
      if (!mustDraw && was) {
        want.push(was);
        this.itemTurn.set(it.key, turnKey);
        this.itemInAct.add(it.key);
        continue;
      }
      const had = was?.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset?.k : undefined;
      // Workflow cards promoted out of this tool stay outside the fold; inside
      // the fold, patch or draw the raw tool row without duplicating its card.
      const rawOnly = this.hasOutCard(it);
      const wasParent: ParentNode | null = was?.parentNode ?? null;
      const next: ChildNode | null = was?.nextSibling ?? null;
      const node = was ? this.updateNode(was, it, rawOnly) : rawOnly ? this.drawItem(it) : this.item(it);
      if (was && was !== node) {
        if (wasParent === body) replaceEntry(was, node, wasParent, next);
        this.sizes.unobserve(was);
      }
      if (was !== node) this.sizes.observe(node);
      if (had && !node.contains(document.activeElement)) [...node.querySelectorAll<HTMLElement>("[data-k]")].find((x) => x.dataset.k === had)?.focus();
      this.nodes.set(it.key, node);
      this.drawnAt.set(it.key, now);
      this.itemTurn.set(it.key, turnKey);
      this.itemInAct.add(it.key);
      want.push(node);
    }
    syncChildren(body, want);
  }

  /** Remove a closed activity fold's body and release its inner node references. */
  private clearActivityBody(turnKey: string, d: HTMLDetailsElement): void {
    const data = this.actData.get(turnKey);
    const body = d.querySelector<HTMLElement>(":scope > .chat-act-body");
    if (data && body) {
      for (const it of data.items) {
        const n = this.nodes.get(it.key);
        if (n && body.contains(n)) {
          this.sizes.unobserve(n);
          this.nodes.delete(it.key);
        }
      }
    }
    body?.remove();
  }

  /** The band a mod draws above the composer: redrawn only when its tree
   *  changed, so a field in it keeps what is typed and its focus. */
  private drawBand(): void {
    const t = this.surface && !this.c.gone ? this.c.band : null;
    const sig = t ? JSON.stringify(t) : "";
    if (sig === this.bandSig) return;
    this.bandSig = sig;
    const focused = this.bandEl.contains(document.activeElement) ? (document.activeElement as HTMLElement) : null;
    const again = focused?.dataset.key ?? null;
    if (!t) {
      this.setBandHidden(true);
      this.bandEl.replaceChildren();
      if (focused) this.box.focus();
      return;
    }
    const acts: BandActs = {
      press: (p, key, href) => void this.op("chat_band", { action: "press", plugin: p.plugin, handle: p.handle, key, ...(href ? { href } : {}) }),
      input: (p, key, kind, value) => void this.op("chat_band", { action: "input", plugin: p.plugin, handle: p.handle, key, kind, value }),
      link: (href, ev) => void follow(href, ev),
      md: (box, text) => void mdInto(box, text),
    };
    this.bandEl.replaceChildren(drawBand(t, acts));
    this.bandEl.setAttribute("aria-label", `From a plugin: ${bandText(t).slice(0, 200)}`);
    this.setBandHidden(false);
    // A redraw keeps the focus on the element with the same key (a Button
    // or an Input, its caret at the end), else it goes to the composer.
    if (focused) {
      const like = again ? this.bandEl.querySelector<HTMLElement>(`[data-key="${CSS.escape(again)}"]`) : null;
      (like ?? this.box).focus();
      if (like instanceof HTMLInputElement) like.setSelectionRange(like.value.length, like.value.length);
    }
  }

  /** Press the band Button whose hotkey is `key`: true when one did. */
  private bandKey(key: string): boolean {
    if (!this.c.band || this.c.gone || this.bandEl.hidden) return false;
    const b = hotkeyButton(this.c.band, key);
    if (!b) return false;
    void this.op("chat_band", { action: "press", plugin: b.plugin, handle: b.handle, key: b.key });
    return true;
  }

  /** A mod's `$.prompt.fill`: `text` goes in the composer, replacing its
   *  draft, after it, or at the caret; never sent from here. */
  private fill(text: string, mode: string): void {
    if (!text || this.box.disabled) return;
    if (this.cmdMode) {
      this.box.value = "";
      this.setCmd(false);
    }
    const v = this.box.value;
    let at: number;
    if (mode === "insert") {
      const a = this.box.selectionStart ?? v.length;
      const b = this.box.selectionEnd ?? a;
      this.box.value = v.slice(0, a) + text + v.slice(b);
      at = a + text.length;
    } else if (mode === "append" && v.trim()) {
      this.box.value = `${v.replace(/\s+$/, "")} ${text}`;
      at = this.box.value.length;
    } else {
      this.box.value = text;
      at = text.length;
    }
    this.drawSend();
    this.grow();
    this.drawHint();
    this.box.focus();
    this.box.setSelectionRange(at, at);
  }

  /** Put `text` in the composer, to edit and send: never sent from here. */
  draft(text: string): void {
    // The chat is gone (its relay ended): say so, so the card's button is not mute.
    if (this.box.disabled) return this.onNote("This chat has ended, so nothing was put in its composer. Start a new chat to send it.");
    if (this.cmdMode) {
      // A command half typed stays out of the message.
      this.box.value = "";
      this.setCmd(false);
    }
    this.box.value = this.box.value.trim() ? `${this.box.value.replace(/\s+$/, "")}\n\n${text}` : text;
    this.drawSend();
    this.grow();
    this.drawHint();
    this.box.focus();
    this.box.setSelectionRange(this.box.value.length, this.box.value.length);
  }

  // ---- the feed ----

  /** Draw reply `it` into its node `d` in place: append the blocks finished
   *  since the last draw, then redraw only the block still coming. False when
   *  the text no longer starts with what was drawn: the caller rebuilds. */
  private textInto(d: HTMLElement, it: Extract<Item, { k: "text" }>): boolean {
    if (!d.classList.contains("chat-msg-a")) return false;
    const was = this.streamed.get(d) ?? (d.childNodes.length === 0 ? { text: "", n: 0 } : null);
    if (!was || !it.text.startsWith(was.text)) return false;
    while (d.childNodes.length > was.n) d.lastChild!.remove();
    const cut = it.done ? it.text.length : Math.max(was.text.length, stableCut(it.text));
    if (cut > was.text.length) {
      d.append(...mdInto(el("div"), it.text.slice(was.text.length, cut)).childNodes);
      was.text = it.text.slice(0, cut);
      was.n = d.childNodes.length;
    }
    if (cut < it.text.length) d.append(...mdInto(el("div"), it.text.slice(cut)).childNodes);
    this.streamed.set(d, was);
    d.classList.toggle("streaming", !it.done);
    // A finished reply's commands get Run.
    if (it.done) this.shell.mark(d);
    return true;
  }

  /** An entry's node, as the workflow views decorate it. */
  private item(it: Item): HTMLElement {
    const raw = this.drawItem(it);
    const outer = this.decorate(it, raw);
    if (outer !== raw && outer.contains(raw)) this.inner.set(outer, raw);
    return outer;
  }

  /** Patch an existing entry node in place when its kind supports it, else
   *  fall back to drawing a fresh node. Keeps decorate() wrappers in place
   *  unless `rawOnly` asks for the undecorated node (activity fold whose
   *  workflow card is promoted outside). */
  private updateNode(was: HTMLElement, it: Item, rawOnly = false): HTMLElement {
    const raw = this.inner.get(was) ?? was;
    if (!this.patchItem(raw, it)) return rawOnly ? this.drawItem(it) : this.item(it);
    if (rawOnly) return raw;
    const outer = this.decorate(it, raw);
    if (outer !== raw && outer.contains(raw)) this.inner.set(outer, raw);
    return outer;
  }

  private patchItem(raw: HTMLElement, it: Item): boolean {
    switch (it.k) {
      case "text":
        return this.textInto(raw, it);
      case "thinking":
        return this.patchThinking(raw, it);
      case "tool":
        return this.patchTool(raw, it);
      case "hooks":
        return this.patchHooks(raw, it);
      case "note":
        return raw.classList.contains("chat-note") || raw.classList.contains("chat-note-fold");
      case "info":
        return raw.classList.contains("chat-info");
      case "card":
        return this.patchCard(raw, it);
      case "shell":
        return this.shell.patch(raw, it);
      case "aside":
        return this.aside.patch(raw, it);
      default:
        return false;
    }
  }

  private drawItem(it: Item): HTMLElement {
    switch (it.k) {
      case "user": {
        const d = el("div", "chat-msg-u");
        if (it.sender !== "you") d.append(el("span", "chat-from", `from ${it.sender}`));
        d.append(mdInto(el("div", "chat-bubble md"), it.text), ...(this.ext.user?.(it) ?? []));
        return d;
      }
      case "text": {
        const d = el("div", "chat-msg-a");
        this.textInto(d, it);
        return d;
      }
      case "thinking":
        return this.thinking(it);
      case "tool":
        return this.tool(it);
      case "hooks": {
        const d = el("div", "chat-hooks");
        this.patchHooks(d, it);
        return d;
      }
      case "note": {
        const t = noteText(it.text);
        const long = t.split("\n").length > 4 || t.length > 400;
        if (!long) return el("div", "chat-note", t);
        return this.fold(it.key, "chat-note-fold", [el("span", "", t.split("\n")[0].slice(0, 120))], () => [el("div", "chat-note", t)]);
      }
      case "info": {
        const d = el("div", `chat-info ${infoTone(it.level)}`);
        d.append(el("span", "chat-info-level", infoLabel(it.level)), el("div", "chat-info-body", it.content));
        return d;
      }
      case "compact":
        return el("div", "chat-sep", `Compacted${it.trigger === "auto" ? " automatically" : ""} · ${it.pre.toLocaleString()} tokens before`);
      case "card":
        return this.card(it);
      case "end":
      {
        // An API error reads in plain words; what the API sent is on hover.
        const d = el("div", `chat-end ${it.status === "interrupted" ? "stopped" : "bad"}`, endText(it.status, it.reason, it.result, it.code));
        if (it.result && !d.textContent?.includes(it.result)) d.title = it.result;
        return d;
      }
      case "resumed":
        return el("div", "chat-sep", it.text ?? "Resumed");
      case "gap":
        return el("div", "chat-sep", "Some events in between are no longer kept");
      case "raw": {
        // A line the relay could not read: one quiet row, its text folded,
        // so a long line neither fills the feed nor takes the scroll.
        const d = el("div", "chat-unknown");
        const name = rawName(it.line);
        d.append(el("span", "chat-unknown-l", name ? `Unknown event · ${name}` : "Unknown event"), this.patchRawLink(null, it.key, () => it.line).box);
        return d;
      }
      case "ext":
        return this.ext.draw?.(it, this.c) ?? el("div", "chat-ext-none");
      case "shell":
        return this.shell.draw(it);
      case "aside":
        return this.aside.draw(it);
    }
  }

  private thinking(it: Extract<Item, { k: "thinking" }>): HTMLElement {
    // Claude kept no text (a redacted or empty block): say so, no fold.
    if (!it.text.trim()) return el("p", "chat-think-none", it.done ? "Thought, with no text kept" : "Thinking…");
    const title = el("span", "chat-think-t", it.done ? "Thinking" : "Thinking…");
    const d = this.fold(it.key, "chat-think", [title], () => []);
    const slots: ThinkSlots = { item: it, title, body: null, built: false, stale: false };
    this.thinkSlots.set(d, slots);
    const fill = () => {
      if (!slots.body) {
        slots.body = el("div", "chat-think-body", slots.item.text);
        d.append(slots.body);
      } else patchText(slots.body, slots.item.text);
      slots.built = true;
      slots.stale = false;
    };
    if (d.open) fill();
    d.addEventListener("toggle", () => {
      if (d.open && (!slots.built || slots.stale)) fill();
    });
    return d;
  }

  private patchThinking(raw: HTMLElement, it: Extract<Item, { k: "thinking" }>): boolean {
    if (!it.text.trim()) {
      if (!raw.classList.contains("chat-think-none")) return false;
      patchText(raw, it.done ? "Thought, with no text kept" : "Thinking…");
      return true;
    }
    const slots = this.thinkSlots.get(raw);
    if (!slots || !(raw instanceof HTMLDetailsElement)) return false;
    slots.item = it;
    patchText(slots.title, it.done ? "Thinking" : "Thinking…");
    if (raw.open) {
      if (!slots.body) {
        slots.body = el("div", "chat-think-body", it.text);
        raw.append(slots.body);
      } else patchText(slots.body, it.text);
      slots.built = true;
      slots.stale = false;
    } else slots.stale = true;
    return true;
  }

  private patchHooks(d: HTMLElement, it: Extract<Item, { k: "hooks" }>): boolean {
    if (!d.classList.contains("chat-hooks")) return false;
    const groups = hookGroups(it.chips, refusedHook(this.c, it));
    while (d.children.length > groups.length) d.lastElementChild!.remove();
    groups.forEach((g, i) => {
      const many = g.n > 1 ? ` ×${g.n}` : "";
      const txt = g.bad ? `${g.label} hook failed${many}` : `${g.label} hook${g.n > 1 ? "s" : ""}${many}`;
      const cls = `chat-chip${g.bad ? " bad" : ""}`;
      const title = g.lines.join("\n");
      let chip = d.children[i] as HTMLElement | undefined;
      if (!chip) {
        chip = el("span", cls, txt);
        d.append(chip);
      } else {
        if (chip.className !== cls) chip.className = cls;
        patchText(chip, txt);
      }
      if (chip.title !== title) chip.title = title;
    });
    d.hidden = !d.childElementCount;
    return true;
  }

  /** A fold that keeps whether the person opened it across redraws; its
   *  body is drawn only while open. */
  private fold(key: string, cls: string, head: (Node | string)[], body: () => Node[]): HTMLDetailsElement {
    const d = el("details", cls);
    const s = el("summary");
    s.append(...head);
    d.append(s);
    d.open = this.opened.has(key);
    if (d.open) d.append(...body());
    // Kept at once: the toggle event comes a task later, and a redraw in
    // between would draw the fold closed again.
    s.addEventListener("click", () => {
      if (d.open) this.opened.delete(key);
      else this.opened.add(key);
    });
    d.addEventListener("toggle", () => {
      if (d.open) {
        this.opened.add(key);
        if (d.children.length === 1) d.append(...body());
      } else this.opened.delete(key);
    });
    return d;
  }

  /** A "Show raw" fold: what the card was made from, patched in place. */
  private patchRawLink(had: RawSlots | null, key: string, what: () => unknown): RawSlots {
    let slots = had;
    if (!slots) {
      const box = el("div", "chat-raw-box");
      const btn = el("button", "chat-raw-link", this.raw.has(key) ? "Hide raw" : "Show raw");
      btn.type = "button";
      btn.dataset.k = `raw:${key}`;
      btn.addEventListener("click", () => {
        if (this.raw.has(key)) this.raw.delete(key);
        else this.raw.add(key);
        this.redraw(key);
      });
      box.append(btn);
      slots = { box, btn, pre: null, what };
    } else slots.what = what;
    const open = this.raw.has(key);
    patchText(slots.btn, open ? "Hide raw" : "Show raw");
    slots.btn.setAttribute("aria-expanded", String(open));
    if (open) {
      const v = slots.what();
      const txt = typeof v === "string" ? v : JSON.stringify(v, null, 2);
      if (!slots.pre) {
        slots.pre = el("pre", "chat-raw", txt);
        slots.box.append(slots.pre);
      } else patchText(slots.pre, txt);
    } else if (slots.pre) {
      slots.pre.remove();
      slots.pre = null;
    }
    return slots;
  }

  /** A call a hook refused (the deep-plan gate, bash-guard), or Claude Code
   *  did without asking: it is over, so it folds to a row like a failed step (what was refused, and by whom),
   *  and opens for the refuser's words. The gate's buttons go in there too
   *  (chat_cards.ts GateCard). */
  private denied(t: Tool): HTMLElement {
    const h = refusalParts(t.hook!);
    const arg = toolSummary(t.name, t.input);
    const mute = noVerdict(t.hook!);
    const by = mute ? "auto mode's check gave no answer" : t.hook!.by ? refuser(t.hook!) : refusedBy(h);
    const sum = [icon("M6 1.5a4.5 4.5 0 1 1 0 9 4.5 4.5 0 0 1 0-9zM3 3l6 6"), el("span", "chat-deny-t", `${t.name} ${mute ? "blocked" : "refused"}`), el("code", "chat-tool-arg", arg), el("span", "chat-deny-by", by)];
    const d = this.fold(t.key, "chat-deny", sum, () => []);
    if (this.raw.has(t.key)) d.open = true;
    const body = el("div", "chat-deny-body");
    // Not twice: many refusals quote the command they refused.
    if (arg && !h.message.includes(arg)) body.append(el("code", "chat-card-arg", arg));
    const msg = el("p", "chat-deny-msg", h.message);
    const raw = this.patchRawLink(null, t.key, () => t.hook!.raw);
    body.append(msg, raw.box);
    d.append(body);
    this.denySlots.set(d, { msg, raw });
    return d;
  }

  private patchDeny(d: HTMLElement, t: Tool): boolean {
    const slots = this.denySlots.get(d);
    if (!slots || !t.hook) return false;
    const h = refusalParts(t.hook);
    patchText(slots.msg, h.message);
    this.patchRawLink(slots.raw, t.key, () => t.hook!.raw);
    return true;
  }

  private tool(t: Tool): HTMLElement {
    const own = toolShape(t, false) === "deny" ? null : this.ext.toolCard?.(t, this.c) ?? null;
    const shape = toolShape(t, !!own);
    if (shape === "deny") return this.denied(t);
    if (shape === "ext" && own) return own;
    const st = toolState(t);
    const arg = el("code", "chat-tool-arg", toolSummary(t.name, t.input));
    const stEl = el("span", `chat-tool-st ${st.cls}`, st.word);
    const head: Node[] = [
      icon(ICONS[t.name] ?? TOOL_ICON),
      el("span", "chat-tool-name", t.name),
      arg,
      stEl,
    ];
    const f = this.fold(t.key, `chat-tool ${st.cls}`, head, () => []);
    const slots: ToolSlots = {
      tool: t, sum: f.firstElementChild as HTMLElement, arg, st: stEl,
      built: false, stale: false,
      hook: null, diff: null, cmd: null, kidsBox: null, kids: new Map(),
      taskSum: null, image: null, out: null, more: null, raw: null, owned: new Set(),
    };
    this.toolSlots.set(f, slots);
    // A raw view the person opened keeps the card open across redraws.
    if (this.raw.has(t.key) && !f.open) f.open = true;
    if (f.open) this.patchToolBody(f, slots);
    f.addEventListener("toggle", () => {
      if (f.open && (!slots.built || slots.stale)) this.patchToolBody(f, slots);
    });
    return f;
  }

  private patchTool(raw: HTMLElement, t: Tool): boolean {
    const own = toolShape(t, false) === "deny" ? null : this.ext.toolCard?.(t, this.c) ?? null;
    const shape = toolShape(t, !!own);
    if (shape === "deny") return this.patchDeny(raw, t);
    if (shape === "ext") return own === raw;
    const slots = this.toolSlots.get(raw);
    if (!slots || !(raw instanceof HTMLDetailsElement)) return false;
    slots.tool = t;
    const st = toolState(t);
    for (const c of ["run", "ok", "bad"] as const) raw.classList.toggle(c, c === st.cls);
    const stCls = `chat-tool-st ${st.cls}`;
    if (slots.st.className !== stCls) slots.st.className = stCls;
    patchText(slots.st, st.word);
    patchText(slots.arg, toolSummary(t.name, t.input));
    if (this.raw.has(t.key) && !raw.open) raw.open = true;
    if (raw.open) this.patchToolBody(raw, slots);
    else slots.stale = true;
    return true;
  }

  /** Patch the body of an open tool fold in place: diff, command, subagent
   *  children (keyed), summary, extension rows, output text, and raw view. */
  private patchToolBody(d: HTMLDetailsElement, slots: ToolSlots): void {
    const t = slots.tool;
    const want: Node[] = [];
    if (t.hook) {
      const txt = t.hook.reason || refusalParts(t.hook).message;
      if (!slots.hook) slots.hook = el("p", "chat-tool-hook", txt);
      else patchText(slots.hook, txt);
      want.push(slots.hook);
    } else slots.hook = null;

    const diff = toolDiff(t.name, t.input);
    if (diff) {
      if (!slots.diff) {
        const pre = el("div", "chat-diff");
        for (const l of diff.lines) pre.append(el("div", `d-${l.t}`, `${l.t === "add" ? "+" : l.t === "del" ? "−" : " "} ${l.s}`));
        if (diff.more) pre.append(el("div", "d-more", `${diff.more} more lines`));
        slots.diff = pre;
      }
      slots.cmd = null;
      want.push(slots.diff);
    } else if (t.name === "Bash") {
      const cmd = String(t.input.command ?? "");
      if (!slots.cmd) slots.cmd = el("pre", "chat-tool-cmd", cmd);
      else patchText(slots.cmd, cmd);
      slots.diff = null;
      want.push(slots.cmd);
    } else {
      slots.diff = null;
      slots.cmd = null;
    }

    if (t.children.length) {
      if (!slots.kidsBox) slots.kidsBox = el("div", "chat-tool-kids");
      const wasKeys = [...slots.kids.keys()];
      const wantKeys = t.children.map((x) => x.key);
      const kd = keyedDiff(wasKeys, wantKeys);
      for (const k of kd.drop) {
        slots.kids.get(k)?.remove();
        slots.kids.delete(k);
      }
      const nextNodes: HTMLElement[] = [];
      for (const child of t.children) {
        const prev = slots.kids.get(child.key);
        if (prev) {
          const parent = prev.parentNode;
          const next = prev.nextSibling;
          const active = document.activeElement;
          const had = prev.contains(active) ? (active as HTMLElement).dataset?.k : undefined;
          const updated = this.updateNode(prev, child);
          if (updated !== prev) {
            replaceEntry(prev, updated, parent, next);
            slots.kids.set(child.key, updated);
          }
          if (had && !updated.contains(document.activeElement)) [...updated.querySelectorAll<HTMLElement>("[data-k]")].find((x) => x.dataset.k === had)?.focus();
          nextNodes.push(updated);
        } else {
          const made = this.item(child);
          slots.kids.set(child.key, made);
          nextNodes.push(made);
        }
      }
      if (kd.prefix) {
        for (let i = wasKeys.length; i < nextNodes.length; i++) slots.kidsBox.append(nextNodes[i]);
      } else {
        syncChildren(slots.kidsBox, nextNodes);
      }
      want.push(slots.kidsBox);
    } else {
      slots.kidsBox = null;
      slots.kids.clear();
    }

    if (t.task?.summary) {
      if (!slots.taskSum) slots.taskSum = el("p", "chat-tool-sum", t.task.summary);
      else patchText(slots.taskSum, t.task.summary);
      want.push(slots.taskSum);
    } else slots.taskSum = null;

    want.push(...(this.ext.tool?.(t, this.c) ?? []));

    if (t.image) {
      slots.image ??= el("p", "chat-tool-sum", imageSizeText(t.image));
      want.push(slots.image);
    }

    // An edit's result says only that it was made; the diff said what. A
    // subagent's call returns a launch receipt; its summary says more.
    if (t.result && ((!diff && !t.task) || t.result.error)) {
      const o = clipOutput(t.result.text);
      if (o.text) {
        if (!slots.out) slots.out = el("pre", `chat-tool-out${t.result.error ? " bad" : ""}`, o.text);
        else {
          slots.out.classList.toggle("bad", t.result.error);
          patchText(slots.out, o.text);
        }
        want.push(slots.out);
      } else slots.out = null;
      if (o.more) {
        const moreTxt = `${o.more} more lines`;
        if (!slots.more) slots.more = el("p", "chat-tool-more", moreTxt);
        else patchText(slots.more, moreTxt);
        want.push(slots.more);
      } else slots.more = null;
    } else {
      slots.out = null;
      slots.more = null;
    }

    if (t.result?.error) {
      slots.raw = this.patchRawLink(slots.raw, t.key, () => ({ tool: t.name, input: t.input, result: t.result!.text }));
      want.push(slots.raw.box);
    } else slots.raw = null;

    // Keep any children decorate() appended directly into this fold (not owned by patchToolBody).
    const wantSet = new Set(want);
    const extra: Node[] = [];
    for (let cur = slots.sum.nextSibling; cur; cur = cur.nextSibling) {
      if (!slots.owned.has(cur) && !wantSet.has(cur)) extra.push(cur);
    }
    slots.owned = wantSet;

    syncChildren(d, [...want, ...extra], slots.sum);
    slots.built = true;
    slots.stale = false;
  }

  /** A permission or question card in the feed: while waiting, a slim
   *  placeholder pointing to the pinned card below; once settled, the
   *  answered or withdrawn record. */
  private card(it: Extract<Item, { k: "card" }>): HTMLElement {
    const d = el("div", `chat-card ${it.ev.kind}`);
    d.dataset.request = it.request_id;
    this.patchCard(d, it);
    return d;
  }

  private patchCard(d: HTMLElement, it: Extract<Item, { k: "card" }>): boolean {
    if (!d.classList.contains("chat-card") || d.dataset.request !== it.request_id) return false;
    const e = it.ev;
    const shape = cardShape(it, this.c.gone);
    const live = shape === "permission-live" || shape === "question-live";
    const pos = live ? waitingPosition(this.c, it.request_id) : null;
    const queued = !!pos && pos.index > 0;
    d.classList.toggle("stub", live);
    d.classList.toggle("queued", live && queued);
    for (const s of ["waiting", "answered", "withdrawn"] as const) d.classList.toggle(s, !live && s === it.state);
    d.classList.toggle("settled", shape === "permission-settled");

    let slots = this.cardSlots.get(d);
    if (!slots || slots.shape !== shape) {
      // First draw, or transitioning between stub and settled: keep the card
      // node itself in place and build the skeleton for its new shape.
      d.replaceChildren();
      slots = { shape };
      this.cardSlots.set(d, slots);
      if (live) {
        const line = el("p", "chat-card-sum");
        const sep = () => {
          const s = el("span", "chat-card-sep", "·");
          s.setAttribute("aria-hidden", "true");
          return s;
        };
        const wait = el("span", "chat-card-wait", "");
        line.append(wait);
        let suffix = "";
        if (e.kind === "permission") {
          const tool = String(e.tool ?? "");
          const input = (e.input ?? {}) as Record<string, unknown>;
          const arg = tool === "Bash" ? String(input.command ?? "") : toolSummary(tool, input);
          if (tool || arg) line.append(sep());
          if (tool) line.append(el("span", "chat-card-tool", tool));
          if (arg) line.append(el("code", "chat-card-sumarg", arg));
          suffix = `${tool} ${arg}`.trim();
        } else {
          const qs = questionsOf(e);
          const first = qs[0]?.question || "Question";
          suffix = qs.length > 1 ? `${first} (+${qs.length - 1} more)` : first;
          line.append(sep(), el("span", "chat-card-sumarg", suffix));
        }
        d.append(line);
        slots.stubLine = line;
        slots.stubWait = wait;
        slots.stubSuffix = suffix;
      } else if (shape === "permission-settled") {
        const tool = String(e.tool ?? "");
        const input = (e.input ?? {}) as Record<string, unknown>;
        const line = el("p", "chat-card-sum");
        const ans = el("span", "chat-card-ans", "");
        line.append(ans, el("span", "chat-card-tool", tool));
        const arg = tool === "Bash" ? String(input.command ?? "") : toolSummary(tool, input);
        if (arg) line.append(el("code", "chat-card-sumarg", arg));
        d.append(line);
        slots.sumLine = line;
        slots.sumAns = ans;
      } else {
        this.buildQuestionSettled(d, slots, e, {});
        const stLine = el("p", "chat-card-st", "");
        d.append(stLine);
        slots.stLine = stLine;
      }
    }

    const by = it.by && it.by !== "dock" ? ` by ${it.by}` : "";
    // The relay's record first: it holds after a reload and for an answer
    // given elsewhere. This page's own words only when it has none.
    const saidWords = answerWords(e, it.answer) || this.answeredWith.get(it.request_id) || "";
    if (live) {
      const label = queued ? "Waiting for your answer: queued" : "Waiting for your answer: below";
      if (slots.stubWait) patchText(slots.stubWait, label);
      if (slots.stubLine) slots.stubLine.title = slots.stubSuffix ? `${label} · ${slots.stubSuffix}` : label;
      return true;
    }
    if (shape === "permission-settled") {
      const tool = String(e.tool ?? "");
      const input = (e.input ?? {}) as Record<string, unknown>;
      const word = it.state === "answered" ? saidWords || "Answered" : it.state === "waiting" ? "Waiting for an answer" : "Withdrawn";
      const arg = tool === "Bash" ? String(input.command ?? "") : toolSummary(tool, input);
      if (slots.sumAns) {
        slots.sumAns.className = `chat-card-ans${saidWords.startsWith("Denied") ? " no" : ""}`;
        patchText(slots.sumAns, `${word}${it.state === "answered" ? by : ""}`);
      }
      if (slots.sumLine) slots.sumLine.title = `${word}${by}: ${tool} ${arg}`.trim();
      return true;
    }
    const answered = answerPicks(e, it.answer);
    for (const qb of slots.qBlocks ?? []) {
      const mine = answered[qb.q.question] ?? [];
      for (const opt of qb.opts) opt.el.classList.toggle("on", mine.includes(opt.label));
    }
    if (slots.stLine) {
      patchText(slots.stLine, it.state === "answered" ? `Answered${by}${saidWords ? `: ${saidWords}` : ""}` : it.state === "waiting" ? "Waiting for an answer" : "Withdrawn");
    }
    return true;
  }

  /** The "n waiting" badge for a pinned card when more than one waits. */
  private pinBadge(count: number): HTMLElement {
    const b = el("span", "chat-pin-count", `${count} waiting`);
    b.hidden = count <= 1;
    return b;
  }

  /** Mark whether the pinned card's scrollport has hidden content above or
   *  below, moving focus back into the chat if hiding the scroll cue would
   *  drop focus to document.body. */
  private syncPinOverflow(card?: HTMLElement | null): void {
    const c = card ?? this.pinEl.querySelector<HTMLElement>(".chat-card.pinned");
    if (!c || this.pinEl.hidden) return;
    const sc = c.querySelector<HTMLElement>(".chat-card-scroll");
    if (!sc) return;
    const moreTop = sc.scrollTop > 2;
    const below = sc.scrollHeight - (sc.scrollTop + sc.clientHeight);
    // Small hysteresis prevents a slight upward nudge from popping an overlay
    // footer back over the bottom choices.
    const wasBottom = c.classList.contains("more-bottom");
    const moreBottom = wasBottom ? below > 2 : below > 12;
    const active = document.activeElement as HTMLElement | null;
    const hidingFocus = !moreBottom && !!active && (!!active.closest(".chat-pin-more") || !!active.closest(".chat-pin-foot.only-more"));
    c.classList.toggle("more-top", moreTop);
    c.classList.toggle("more-bottom", moreBottom);
    if (hidingFocus) this.focus();
  }

  /** Draw or patch the oldest waiting card pinned above the composer. */
  private drawPin(focusKey?: string, force = false): void {
    const pin = pinnedWaiting(this.c);
    if (!pin) {
      if (!this.pinEl.hidden || this.pinId) {
        this.pinId = "";
        this.pinSig = "";
        this.setPinHidden(true);
        this.pinEl.replaceChildren();
      }
      return;
    }
    const bodySig = JSON.stringify([
      pin.id,
      this.denying === pin.id,
      this.other.startsWith(`${pin.id}\n`) ? this.other : "",
      this.picks.get(pin.id) ?? null,
      this.previewOf.get(pin.id) ?? "",
    ]);
    const existing = this.pinEl.firstElementChild as HTMLElement | null;
    const existingSlots = existing ? this.cardSlots.get(existing) : undefined;
    if (!force && bodySig === this.pinSig && !this.pinEl.hidden && existing && existingSlots) {
      if (existingSlots.pinBadge) {
        patchText(existingSlots.pinBadge, `${pin.count} waiting`);
        existingSlots.pinBadge.hidden = pin.count <= 1;
        requestAnimationFrame(() => existing.isConnected && this.syncPinOverflow(existing));
      }
      return;
    }
    const same = pin.id === this.pinId && !!existing && !!existingSlots && existing.dataset.request === pin.id;
    const had = same && this.pinEl.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset?.k : undefined;
    if (same && existing && existingSlots) {
      existing.classList.toggle("denying", this.denying === pin.id);
      if (existingSlots.pinBadge) {
        patchText(existingSlots.pinBadge, `${pin.count} waiting`);
        existingSlots.pinBadge.hidden = pin.count <= 1;
      }
      if (pin.ev.kind === "permission" && existingSlots.body) {
        this.syncDenyForm(existingSlots.body, existingSlots, pin.id, permissionChoices(pin.ev).length);
        if (existingSlots.pinDenyBtn) {
          if (this.denying === pin.id) existingSlots.pinDenyBtn.remove();
          else if (!existingSlots.pinDenyBtn.isConnected && existingSlots.foot) existingSlots.foot.insertBefore(existingSlots.pinDenyBtn, existingSlots.foot.firstChild);
        }
      } else if (pin.ev.kind !== "permission") {
        this.syncQuestionLive(existingSlots, pin.id, pin.ev);
      }
      this.setPinHidden(false);
      this.pinSig = bodySig;
      this.syncPinOverflow(existing);
      requestAnimationFrame(() => existing.isConnected && this.syncPinOverflow(existing));
      if (focusKey) [...existing.querySelectorAll<HTMLElement>("[data-k]")].find((x) => x.dataset.k === focusKey)?.focus();
      else if (had && !existing.contains(document.activeElement)) [...existing.querySelectorAll<HTMLElement>("[data-k]")].find((x) => x.dataset.k === had)?.focus();
      return;
    }

    const card = el("div", `chat-card ${pin.ev.kind} waiting pinned${this.denying === pin.id ? " denying" : ""}`);
    card.dataset.request = pin.id;
    const scroller = el("div", "chat-card-scroll");
    const body = el("div", "chat-card-body");
    const foot = el("div", "chat-pin-foot");
    const shape: CardShape = pin.ev.kind === "permission" ? "permission-live" : "question-live";
    const slots: CardSlots = { shape, body, foot };
    this.cardSlots.set(card, slots);
    if (pin.ev.kind === "permission") {
      this.buildPermissionLive(body, slots, pin.id, pin.ev, pin.count);
      foot.classList.add("only-more");
      // Keep Deny one tap away even when a short window scrolls choices below the fold.
      const choices = permissionChoices(pin.ev);
      const denyIdx = choices.findIndex((c) => c.deny);
      if (denyIdx >= 0) {
        const denyCh = choices[denyIdx];
        const db = el("button", "chat-pin-deny");
        db.type = "button";
        db.append(el("kbd", "", String(denyIdx + 1)), el("span", "chat-choice-l", denyCh.label));
        db.addEventListener("click", () => this.choose(pin.id, denyCh));
        slots.pinDenyBtn = db;
        if (this.denying !== pin.id) foot.append(db);
      }
    } else {
      const hasSticky = this.buildQuestionLive(body, slots, pin.id, pin.ev, pin.count, foot);
      if (!hasSticky) foot.classList.add("only-more");
    }
    const more = el("button", "chat-pin-more");
    more.type = "button";
    const moreLabel = pin.ev.kind === "permission" ? "More choices" : questionsOf(pin.ev).length > 1 ? "More questions" : "More options";
    more.append(icon("M3 4.5 6 7.5 9 4.5"), document.createTextNode(moreLabel));
    more.addEventListener("click", () => {
      scroller.scrollBy({ top: Math.max(100, Math.round(scroller.clientHeight * 0.7)), behavior: glide() });
    });
    foot.append(more);
    scroller.append(body);
    card.append(scroller, foot);
    scroller.addEventListener("scroll", () => this.syncPinOverflow(card));
    this.pinEl.replaceChildren(card);
    this.setPinHidden(false);
    this.pinId = pin.id;
    this.pinSig = bodySig;
    this.syncPinOverflow(card);
    requestAnimationFrame(() => card.isConnected && this.syncPinOverflow(card));
    const k = focusKey ?? had;
    if (k) [...card.querySelectorAll<HTMLElement>("[data-k]")].find((x) => x.dataset.k === k)?.focus();
  }

  private buildPermissionLive(d: HTMLElement, slots: CardSlots, id: string, e: Ev, count = 0): void {
    const tool = String(e.tool ?? "");
    const input = (e.input ?? {}) as Record<string, unknown>;
    const head = el("div", "chat-card-head");
    const badge = this.pinBadge(count);
    slots.pinBadge = badge;
    head.append(el("p", "chat-card-t", `Claude asks to use ${tool}`), badge);
    d.append(head);
    const what = String(e.description ?? "");
    if (what) d.append(el("p", "chat-card-d", what));
    const arg = tool === "Bash" ? String(input.command ?? "") : toolSummary(tool, input);
    if (arg) d.append(el("code", "chat-card-arg", arg));
    if (e.blocked_path) d.append(el("p", "chat-card-d", `It reaches outside the allowed folders: ${String(e.blocked_path)}`));
    const choices = permissionChoices(e);
    const btns = el("div", "chat-card-btns");
    choices.forEach((ch, i) => {
      const b = el("button", `chat-choice${i === 0 ? " primary" : ""}${ch.deny ? " deny" : ""}`);
      b.type = "button";
      b.dataset.k = `choice:${i}`;
      b.append(el("kbd", "", String(i + 1)), el("span", "chat-choice-l", ch.label));
      if (ch.detail) b.append(el("span", "chat-choice-d", ch.detail));
      b.addEventListener("click", () => this.choose(id, ch));
      btns.append(b);
    });
    const lasting = this.foldLasting && this.unfolded !== id ? lastingChoices(choices) : [];
    if (lasting.length) {
      const rows = [...btns.children].filter((_, i) => lasting.includes(choices[i])) as HTMLElement[];
      for (const r of rows) r.hidden = true;
      // Last, so the number keys still count the choices alone.
      const more = el("button", "chat-choice chat-lasting");
      more.type = "button";
      more.dataset.k = "lasting";
      more.setAttribute("aria-expanded", "false");
      more.append(el("span", "chat-choice-l", "Always allow…"), el("span", "chat-choice-d", `${lasting.length} choices`));
      more.addEventListener("click", () => {
        this.unfolded = id;
        for (const r of rows) r.hidden = false;
        more.remove();
        // One comes up where this was: a second tap of the same press must not
        // grant it for good.
        for (const r of rows) r.inert = true;
        setTimeout(() => {
          for (const r of rows) r.inert = false;
          if (!document.activeElement || document.activeElement === document.body) rows[0].focus({ preventScroll: true });
        }, UNFOLD_MS);
        this.syncPinOverflow();
      });
      btns.append(more);
    }
    d.append(btns);
    slots.denyForm = null;
    this.syncDenyForm(d, slots, id, choices.length);
  }

  private syncDenyForm(d: HTMLElement, slots: CardSlots, id: string, choiceCount: number): void {
    if (this.denying === id) {
      if (slots.denyForm) return;
      const f = el("form", "chat-deny-form");
      const reason = el("input", "chat-deny-in");
      reason.placeholder = "Why not? Claude reads this";
      reason.setAttribute("aria-label", "Why you deny it");
      reason.dataset.k = "reason";
      reason.value = this.typed.get(`deny:${id}`) ?? "";
      reason.addEventListener("input", () => this.typed.set(`deny:${id}`, reason.value));
      f.addEventListener("keydown", (ev) => {
        if (ev.key === "Escape") {
          ev.preventDefault();
          ev.stopPropagation();
          this.denying = "";
          this.redraw(`card:${id}`, "choice:" + (choiceCount - 1));
        }
      });
      const go = el("button", "chat-choice deny", "Deny");
      go.type = "submit";
      f.append(reason, go);
      f.addEventListener("submit", (ev) => {
        ev.preventDefault();
        const why = reason.value.trim();
        void this.answer(id, denyResponse(why), undefined, why ? `Denied, “${why}”` : "Denied");
      });
      slots.denyForm = f;
      d.append(f);
      requestAnimationFrame(() => reason.isConnected && document.activeElement !== reason && reason.focus());
    } else if (slots.denyForm) {
      slots.denyForm.remove();
      slots.denyForm = null;
    }
  }

  private buildQuestionLive(d: HTMLElement, slots: CardSlots, id: string, e: Ev, count = 0, foot?: HTMLElement): boolean {
    const qs = questionsOf(e);
    slots.qBlocks = [];
    let n = 0;
    const badge = this.pinBadge(count);
    slots.pinBadge = badge;
    let badged = false;
    for (const q of qs) {
      const box = el("div", "chat-q-block");
      if (q.header) {
        if (!badged) {
          badged = true;
          const head = el("div", "chat-card-head");
          head.append(el("span", "chat-chip", q.header), badge);
          box.append(head);
        } else box.append(el("span", "chat-chip", q.header));
      }
      const title = el("p", "chat-card-t", q.question || "Claude asks a question");
      if (!badged) {
        badged = true;
        const head = el("div", "chat-card-head");
        head.append(title, badge);
        box.append(head);
      } else box.append(title);
      if (q.multi) box.append(el("p", "chat-card-d", "Pick any that apply, then Submit."));
      const optsDiv = el("div", "chat-card-opts");
      optsDiv.setAttribute("role", q.multi ? "group" : "radiogroup");
      const opts: { label: string; el: HTMLElement }[] = [];
      for (const o of q.options) {
        n++;
        const b = el("button", "chat-opt");
        b.type = "button";
        b.dataset.k = `opt:${q.question}:${o.label}`;
        b.setAttribute(q.multi ? "aria-pressed" : "aria-checked", "false");
        if (!q.multi) b.setAttribute("role", "radio");
        b.append(el("kbd", n > 9 ? "none" : "", String(Math.min(n, 9))), el("span", "chat-choice-l", o.label));
        if (n > 9) b.firstElementChild!.setAttribute("aria-hidden", "true");
        if (o.description.length + o.label.length > 48) b.classList.add("wide");
        if (q.multi) {
          b.classList.add("multi");
          const tick = el("span", "chat-opt-box");
          tick.append(icon("M2.5 6.3 5 8.8l4.5-5.3"));
          b.append(tick);
        }
        if (o.description) b.append(el("span", "chat-choice-d", o.description));
        b.addEventListener("click", () => this.pick(id, q.question, o.label, q.multi));
        if (o.preview) {
          const show = () => {
            if (this.previewOf.get(id) === o.label) return;
            this.previewOf.set(id, o.label);
            this.redraw(`card:${id}`);
          };
          b.addEventListener("mouseenter", show);
          b.addEventListener("focus", show);
        }
        optsDiv.append(b);
        opts.push({ label: o.label, el: b });
      }
      box.append(optsDiv);
      d.append(box);
      slots.qBlocks.push({ q, box, optsDiv, opts, preview: null, previewLabel: "", otherBtn: null, otherForm: null });
    }
    if (!badged) d.append(badge);
    let hasFoot = false;
    if (qs.some((q) => q.multi)) {
      const s = el("button", "chat-choice primary", "Submit");
      s.type = "button";
      s.dataset.k = "submit";
      s.addEventListener("click", () => {
        const ready = questionResponse(e, this.picks.get(id) ?? {});
        if (ready) void this.answer(id, ready, undefined, said(ready));
      });
      (foot ?? d).append(s);
      slots.submitBtn = s;
      hasFoot = true;
    } else slots.submitBtn = null;
    if (qs.length > 1) {
      const prog = el("span", "chat-pin-prog", "");
      (foot ?? d).append(prog);
      slots.progEl = prog;
      hasFoot = true;
    } else slots.progEl = null;
    this.syncQuestionLive(slots, id, e);
    return hasFoot;
  }

  private syncQuestionLive(slots: CardSlots, id: string, e: Ev): void {
    const picks = this.picks.get(id) ?? {};
    const preview = this.previewOf.get(id);
    for (const qb of slots.qBlocks ?? []) {
      const mine = picks[qb.q.question] ?? [];
      for (const opt of qb.opts) {
        const on = mine.includes(opt.label);
        opt.el.classList.toggle("on", on);
        opt.el.setAttribute(qb.q.multi ? "aria-pressed" : "aria-checked", String(on));
      }
      const shown = qb.q.options.find((o) => o.label === preview && o.preview);
      if (shown) {
        if (!qb.preview || qb.previewLabel !== shown.label) {
          const nextPrev = mdInto(el("div", "chat-preview"), shown.preview);
          if (qb.preview) qb.preview.replaceWith(nextPrev);
          else qb.box.insertBefore(nextPrev, qb.otherForm ?? qb.otherBtn ?? null);
          qb.preview = nextPrev;
          qb.previewLabel = shown.label;
        }
      } else if (qb.preview) {
        qb.preview.remove();
        qb.preview = null;
        qb.previewLabel = "";
      }
      const key = `${id}\n${qb.q.question}`;
      if (this.other === key) {
        if (qb.otherBtn) {
          qb.otherBtn.remove();
          qb.otherBtn = null;
        }
        if (!qb.otherForm) {
          const f = el("form", "chat-other-form");
          const words = el("input", "chat-other-in");
          words.placeholder = "Your own answer";
          words.setAttribute("aria-label", `Your own answer to: ${qb.q.question}`);
          words.dataset.k = "other";
          words.value = this.typed.get(`other:${key}`) ?? "";
          words.addEventListener("input", () => this.typed.set(`other:${key}`, words.value));
          f.addEventListener("keydown", (ev) => {
            if (ev.key === "Escape") {
              ev.preventDefault();
              ev.stopPropagation();
              this.other = "";
              this.redraw(`card:${id}`, `other:${qb.q.question}`);
            }
          });
          const go = el("button", "chat-choice", "Answer");
          go.type = "submit";
          // Pictures and files pasted or dropped here go with this answer.
          const files = el("span", "chat-other-files");
          const drawFiles = () => {
            const have = this.answerFiles.get(key) ?? [];
            files.hidden = !have.length;
            files.replaceChildren(...have.map((p) => {
              const b = el("button", "chat-other-file", p.split("/").pop() ?? p);
              b.type = "button";
              b.title = `${p}: take it off this answer`;
              b.setAttribute("aria-label", `Take ${p.split("/").pop()} off this answer`);
              b.append(icon("M3 3l6 6M9 3 3 9"));
              b.addEventListener("click", () => {
                this.answerFiles.set(key, (this.answerFiles.get(key) ?? []).filter((x) => x !== p));
                drawFiles();
                words.focus();
              });
              return b;
            }));
          };
          const addFiles = (paths: string[]) => {
            this.answerFiles.set(key, [...new Set([...(this.answerFiles.get(key) ?? []), ...paths])]);
            drawFiles();
            words.focus();
          };
          this.fileDrops.set(f, addFiles);
          words.addEventListener("paste", (ev) => {
            const d = ev.clipboardData;
            const plain = d?.getData("text/plain") ?? "";
            const items = [...(d?.items ?? [])].map((i) => ({ kind: i.kind, type: i.type }));
            if (transport().kind !== "app" || !pasteNeedsClip([...(d?.types ?? [])], items, plain.length > 0)) return;
            ev.preventDefault();
            void invoke<{ kind: string; path?: string; paths?: string[]; text?: string }>("clip_read", { preferImage: pastePrefersImage(plain, d?.getData("text/html") ?? "") }).then(
              (c) => {
                if (c.kind === "image" && c.path) addFiles([c.path]);
                else if (c.kind === "files" && c.paths?.length) addFiles(c.paths);
                else if (c.kind === "text" && c.text) {
                  words.setRangeText(c.text, words.selectionStart ?? words.value.length, words.selectionEnd ?? words.value.length, "end");
                  words.dispatchEvent(new Event("input"));
                }
              },
              (e) => this.onNote(`Couldn't read the clipboard: ${String(e)}`),
            );
          });
          drawFiles();
          f.append(files, words, go);
          f.addEventListener("submit", (ev) => {
            ev.preventDefault();
            const said = answerWithFiles(words.value, this.answerFiles.get(key) ?? []);
            // Emptied, a typed answer to pick-any comes off the picks.
            if (!said && !qb.q.multi) return;
            this.other = "";
            this.pick(id, qb.q.question, said, qb.q.multi, true);
          });
          qb.otherForm = f;
          qb.box.append(f);
          requestAnimationFrame(() => words.isConnected && document.activeElement !== words && words.focus());
        }
      } else {
        if (qb.otherForm) {
          qb.otherForm.remove();
          qb.otherForm = null;
        }
        if (!qb.otherBtn) {
          const o = el("button", "chat-other", "Other…");
          o.type = "button";
          o.dataset.k = `other:${qb.q.question}`;
          o.addEventListener("click", () => {
            this.other = key;
            this.redraw(`card:${id}`);
          });
          qb.otherBtn = o;
          qb.box.append(o);
        }
        // An answer already typed shows on the button; a press edits it.
        const typed = mine.find((m) => !qb.opts.some((o) => o.label === m));
        patchText(qb.otherBtn, typed ? `Other: ${typed}` : "Other…");
        qb.otherBtn.classList.toggle("on", !!typed);
        qb.otherBtn.title = typed ? "Change your answer" : "Answer in your own words";
      }
    }
    if (slots.submitBtn) {
      slots.submitBtn.disabled = !questionResponse(e, picks);
      const n = (slots.qBlocks ?? []).reduce((sum, qb) => sum + (picks[qb.q.question]?.length ?? 0), 0);
      patchText(slots.submitBtn, n ? `Submit (${n})` : "Submit");
    }
    if (slots.progEl) {
      const prog = answeredCount(e, picks);
      patchText(slots.progEl, `${prog.done} of ${prog.total} answered`);
    }
  }

  private buildQuestionSettled(d: HTMLElement, slots: CardSlots, e: Ev, answered: Record<string, string[]>): void {
    const qs = questionsOf(e);
    slots.qBlocks = [];
    for (const q of qs) {
      const box = el("div", "chat-q-block");
      if (q.header) box.append(el("span", "chat-chip", q.header));
      box.append(el("p", "chat-card-t", q.question || "Claude asks a question"));
      const optsDiv = el("div", "chat-card-opts");
      optsDiv.setAttribute("role", q.multi ? "group" : "radiogroup");
      const mine = answered[q.question] ?? [];
      const opts: { label: string; el: HTMLElement }[] = [];
      for (const o of q.options) {
        const chip = el("span", `chat-chip${mine.includes(o.label) ? " on" : ""}`, o.label);
        optsDiv.append(chip);
        opts.push({ label: o.label, el: chip });
      }
      box.append(optsDiv);
      d.append(box);
      slots.qBlocks.push({ q, box, optsDiv, opts, preview: null, previewLabel: "", otherBtn: null, otherForm: null });
    }
  }

  /** A permission choice: Deny asks for a reason first; the rest answer. */
  private choose(id: string, ch: Choice): void {
    if (ch.deny) {
      this.denying = id;
      this.redraw(`card:${id}`);
      return;
    }
    void this.answer(id, ch.response!, ch.mode, ch.label);
  }

  /** A question's pick. A single choice answers the card once every
   *  question has one; a multi-select toggles and waits for Submit. */
  private pick(id: string, question: string, label: string, multi: boolean, own = false): void {
    const card = this.c.pending.get(id);
    if (!card) return;
    const picks = { ...(this.picks.get(id) ?? {}) };
    const had = picks[question] ?? [];
    if (!multi) picks[question] = [label];
    else if (own) {
      // A typed answer joins the ticks, in place of the one typed before it.
      const listed = questionsOf(card).find((q) => q.question === question)?.options.map((o) => o.label) ?? [];
      picks[question] = [...new Set([...had.filter((x) => listed.includes(x)), ...(label ? [label] : [])])];
    } else picks[question] = had.includes(label) ? had.filter((x) => x !== label) : [...had, label];
    this.picks.set(id, picks);
    const done = questionResponse(card, picks);
    const anyMulti = questionsOf(card).some((q) => q.multi);
    if (done && !anyMulti) void this.answer(id, done, undefined, said(done));
    else {
      // A number typed in the empty box leaves the keys there: more numbers,
      // then Enter to submit.
      this.redraw(`card:${id}`, multi && document.activeElement !== this.box ? `opt:${question}:${label}` : undefined);
    }
  }

  /** Whether `e` shows whole inside `box`, clear of `insetBottom` pixels.
   *  A button taller than the clear scrollport counts as in view once its top
   *  edge is visible at the top. */
  private inView(e: HTMLElement, box: HTMLElement = this.feed, insetBottom = 0): boolean {
    const r = e.getBoundingClientRect();
    const b = box.getBoundingClientRect();
    const avail = Math.max(0, b.height - insetBottom);
    if (r.height <= 0 || avail <= 0) return false;
    if (r.height > avail) return r.top >= b.top - 1 && r.top <= b.top + 1;
    return r.top >= b.top - 1 && r.bottom <= b.bottom - insetBottom + 1;
  }

  /** A number key: pick that choice on the oldest waiting card (pinned in the dock). */
  private numberKey(n: number): boolean {
    const id = oldestWaiting(this.c);
    const card = id ? this.c.pending.get(id) : undefined;
    if (!id || !card || this.c.gone) return false;
    const node = this.pinEl.hidden ? null : this.pinEl.querySelector<HTMLElement>(".chat-card");
    const scroller = node?.querySelector<HTMLElement>(".chat-card-scroll");
    if (!node || !scroller || node.dataset.request !== id) return false;
    // In a tall pinned card, scroll an off-screen choice into view first:
    // nobody answers a choice they cannot see. The next press answers it.
    const btn = node.querySelectorAll<HTMLElement>(".chat-card-body button.chat-choice, .chat-card-body button.chat-opt")[n - 1];
    // Folded away: show it, and the next press answers.
    if (btn?.hidden) {
      node.querySelector<HTMLElement>(".chat-lasting")?.click();
      return true;
    }
    if (btn?.inert) return true;
    const overlay = node.querySelector<HTMLElement>(".chat-pin-foot.only-more");
    const inset = overlay && overlay.offsetHeight > 0 ? overlay.offsetHeight : 0;
    const stickyDeny = card.kind === "permission" && !!permissionChoices(card)[n - 1]?.deny && (node.querySelector<HTMLElement>(".chat-pin-deny")?.offsetHeight ?? 0) > 0;
    if (btn && !stickyDeny && !this.inView(btn, scroller, inset)) {
      const r = btn.getBoundingClientRect();
      const b = scroller.getBoundingClientRect();
      const avail = Math.max(0, b.height - inset);
      if (r.height > avail) {
        scroller.scrollTop += r.top - b.top;
      } else {
        const pad = Math.min(8, Math.max(0, Math.floor((avail - r.height) / 2)));
        if (r.top < b.top) scroller.scrollTop += r.top - b.top - pad;
        else if (r.bottom > b.bottom - inset) scroller.scrollTop += r.bottom - (b.bottom - inset) + pad;
      }
      this.syncPinOverflow(node);
      node.classList.remove("nudge");
      void node.offsetWidth;
      node.classList.add("nudge");
      return true;
    }
    if (card.kind === "permission") {
      const ch = permissionChoices(card)[n - 1];
      if (!ch) return false;
      this.choose(id, ch);
      return true;
    }
    // A question: the nth option across its questions, in order.
    let i = 0;
    for (const q of questionsOf(card)) {
      for (const o of q.options) {
        if (++i === n) {
          this.pick(id, q.question, o.label, q.multi);
          return true;
        }
      }
    }
    return false;
  }

  private async answer(id: string, response: Record<string, unknown>, mode?: string, words?: string): Promise<void> {
    // Asked now: the card's redraw below takes its focused control away.
    const here = this.el.contains(document.activeElement);
    const c = this.c;
    try {
      await invoke("chat_answer", { surfaceId: this.surface, requestId: id, response, by: "dock" });
      this.picks.delete(id);
      // Cleared before the redraw, so no reason box comes back to take focus.
      if (this.denying === id) this.denying = "";
      for (const k of [...this.typed.keys()]) if (k === `deny:${id}` || k.startsWith(`other:${id}\n`)) this.typed.delete(k);
      for (const k of [...this.answerFiles.keys()]) if (k.startsWith(`${id}\n`)) this.answerFiles.delete(k);
      if (words) {
        this.answeredWith.set(id, words);
        this.redraw(`card:${id}`);
      }
      if (mode) {
        // The relay's next init says the mode too; the pill shows it now.
        c.mode = mode;
        if (c === this.c) this.drawDock();
      }
      // Another chat shows by now: the keys are its.
      if (c !== this.c) return;
      // Keys go back to the box, where the next message is written.
      if (here && document.activeElement !== this.box) this.focus();
    } catch (e) {
      this.onNote(String(e));
    }
  }

  private async interrupt(): Promise<void> {
    // A chat still loading has no Stop on screen: a press then was meant for
    // the one before it.
    if (!this.c.running || this.holdTo !== null) return;
    try {
      await invoke("chat_interrupt", { surfaceId: this.surface });
    } catch (e) {
      this.onNote(String(e));
    }
  }

  /** Redraw one entry now (a person's click, not an event), patching it in
   *  place when possible, and put focus back on `focusKey` or the control
   *  that had it if focus left the node. */
  private redraw(entry: string, focusKey?: string): void {
    // A pinned card lives in the dock, not the feed.
    if (this.pinId && entry === `card:${this.pinId}`) {
      this.drawPin(focusKey, true);
      this.drawHint();
      return;
    }
    // An entry inside a subagent's card redraws with that card.
    const key = this.c.index.get(entry)?.top ?? entry;
    const it = this.c.index.get(key)?.it;
    const was = this.nodes.get(key);
    if (!it || !was) return;
    // Asked before the patch: after a fallback swap, focus has left the old node.
    const had = was.contains(document.activeElement) ? (document.activeElement as HTMLElement).dataset?.k : undefined;
    const rawOnly = this.itemInAct.has(key) && this.hasOutCard(it);
    const parent = was.parentNode;
    const next = was.nextSibling;
    const node = this.updateNode(was, it, rawOnly);
    if (was !== node) {
      replaceEntry(was, node, parent, next);
      this.sizes.unobserve(was);
      this.sizes.observe(node);
      this.nodes.set(key, node);
    }
    this.drawnAt.set(key, performance.now());
    if (focusKey) [...node.querySelectorAll<HTMLElement>("[data-k]")].find((x) => x.dataset.k === focusKey)?.focus();
    else if (had && !node.contains(document.activeElement)) [...node.querySelectorAll<HTMLElement>("[data-k]")].find((x) => x.dataset.k === had)?.focus();
    this.drawHint();
  }

  // ---- the slash menu ----

  private drawSlash(): void {
    const found = !this.cmdMode && (document.activeElement === this.box || this.slash) ? slashMatches(this.c, this.box.value) : null;
    // A share's guest has no Bosun to ask: its /btw goes to Claude.
    // Nor are a guest's voyages its own: /voyage is the app's.
    const items = found && !this.aside.available() ? found.filter((s) => s !== BTW && s !== VOYAGE) : found;
    if (!items || !items.length) {
      this.slash = null;
      this.slashEl.hidden = true;
      this.slashEl.replaceChildren();
      this.box.removeAttribute("aria-activedescendant");
      return;
    }
    const at = this.slash ? Math.min(this.slash.at, items.length - 1) : 0;
    this.slash = { items, at };
    this.slashEl.hidden = false;
    this.slashEl.replaceChildren(
      ...items.map((s, i) => {
        const row = el("div", `chat-slash-row${i === at ? " on" : ""}${s.terminal ? " off" : ""}`);
        row.id = `chat-slash-${i}`;
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", String(i === at));
        if (s.terminal) row.setAttribute("aria-disabled", "true");
        row.append(el("b", "", `/${s.name}`));
        if (s.hint) row.append(el("span", "chat-slash-hint", s.hint));
        row.append(el("span", "chat-slash-d", s.terminal ? `runs in a terminal, then back to the chat${s.description ? ` · ${s.description}` : ""}` : s.description));
        // A press, not a click: the box keeps focus.
        row.addEventListener("mousedown", (e) => {
          e.preventDefault();
          this.takeSlash(i);
        });
        return row;
      }),
    );
    this.box.setAttribute("aria-activedescendant", `chat-slash-${at}`);
    this.slashEl.querySelector(".on")?.scrollIntoView({ block: "nearest" });
  }

  /** The menu's keys: arrows move, Enter or Tab takes, Escape closes. */
  /** ↑ in an empty box brings back the prompts sent before; ↓ goes forward. */
  private recallKey(e: KeyboardEvent): boolean {
    if (this.cmdMode || !ownChat()) return false;
    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return false;
    const r = recallStep(e, { value: this.box.value, start: this.box.selectionStart, end: this.box.selectionEnd }, ownPrompts(this.c.items), this.recall);
    if (!r) return false;
    e.preventDefault();
    this.recall = r.now;
    this.fillBox(r.value);
    return true;
  }

  /** Files dropped at (x, y): an open Other form there takes them, and the
   *  composer does not. */
  takeDrop(x: number, y: number, paths: string[]): boolean {
    const f = document.elementFromPoint(x, y)?.closest(".chat-other-form");
    const take = f && this.fileDrops.get(f);
    if (!take) return false;
    take(paths);
    return true;
  }

  /** Put `text` in the composer, the caret at its end. */
  private fillBox(text: string): void {
    this.box.value = text;
    this.box.setSelectionRange(text.length, text.length);
    this.grow();
    this.drawSend();
    this.drawHint();
  }

  /** Take a queued message back into the composer. The relay lets go of it
   *  first: one that went out meanwhile is not typed a second time. */
  private async editQueued(id: string, text: string): Promise<void> {
    const mine = this.surface;
    try {
      await invoke("chat_cancel", { surfaceId: mine, id });
    } catch (e) {
      this.onNote(String(e));
      return;
    }
    // Another chat shows by now: the text waits there as its draft.
    if (mine !== this.surface) {
      this.drafts.set(mine, editBack(text, this.drafts.get(mine) ?? ""));
      return;
    }
    if (this.cmdMode) this.setCmd(false);
    this.fillBox(editBack(text, this.box.value));
    this.box.focus();
  }

  private slashKey(e: KeyboardEvent): boolean {
    if (!this.slash || e.isComposing) return false;
    const n = this.slash.items.length;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      this.slash.at = (this.slash.at + (e.key === "ArrowDown" ? 1 : n - 1)) % n;
    } else if (e.key === "Enter" && !e.shiftKey && this.box.value === `/${this.slash.items[this.slash.at].name}`) {
      // The command is typed in full: Enter sends it, as with no menu.
      this.slash = null;
      this.slashEl.hidden = true;
      this.slashEl.replaceChildren();
      return false;
    } else if ((e.key === "Enter" && !e.shiftKey) || e.key === "Tab") {
      this.takeSlash(this.slash.at);
    } else if (e.key === "Escape") {
      this.slash = null;
      this.slashEl.hidden = true;
      this.slashEl.replaceChildren();
      e.preventDefault();
      return true;
    } else return false;
    e.preventDefault();
    if (this.slash) this.drawSlash();
    return true;
  }

  private takeSlash(i: number): void {
    const s = this.slash?.items[i];
    if (!s) return;
    this.box.value = `/${s.name} `;
    this.slash = null;
    this.slashEl.hidden = true;
    this.slashEl.replaceChildren();
    this.grow();
    this.box.focus();
    this.drawHint();
  }

  // ---- the composer's pills and hint ----

  /** The model and permission mode pills, and Stop while a turn runs. */
  private pillSig = "";
  private drawPills(): void {
    const c = this.c;
    const off = c.gone || !this.surface;
    this.stopBtn.hidden = !c.running || off;
    // Rebuilt only when what they show changed: an open dropdown stays open.
    const sig = JSON.stringify([c.model, c.models, c.mode, off, c.remote, !!this.remotePop]);
    if (sig === this.pillSig && this.pills.childElementCount) return;
    this.pillSig = sig;
    const pill = (label: string, title: string, now: string, values: string[], name: (v: string) => string, set: (v: string) => void) => {
      const s = el("select", "chat-pill");
      s.setAttribute("aria-label", label);
      s.title = title;
      s.disabled = off;
      for (const v of now && !values.includes(now) ? [now, ...values] : values) {
        const o = el("option", "", name(v));
        o.value = v;
        o.selected = v === now;
        s.append(o);
      }
      s.addEventListener("change", () => set(s.value));
      return s;
    };
    const model = pill("Model", "The model this chat's next turns use", c.model, pillModels(c), (v) => modelLabel(c, v), (v) => void this.setting({ model: v }, () => (c.model = v)));
    const mode = pill("Permission mode", "What Claude may do without asking", c.mode || "default", pillModes(c.firstMode), modeName, (v) => void this.setting({ permissionMode: v }, () => (c.mode = v)));
    this.pills.replaceChildren(model, mode, ...(this.ext.pills?.(c) ?? []), this.remoteBtn(off));
    // An open popover is drawn again from the state now: a link that came
    // since enables Copy and Open, and a new link replaces the old one.
    if (this.remotePop) {
      const had = this.remotePop.contains(document.activeElement) ? (document.activeElement as HTMLElement).textContent : null;
      this.remotePop = this.remotePopover();
      this.pills.append(this.remotePop);
      if (had) [...this.remotePop.querySelectorAll<HTMLButtonElement>(".chat-remote-act")].find((x) => x.textContent === had && !x.disabled)?.focus();
    }
  }

  /** Remote Control's button: off, connecting (it pulses), connected (lit)
   *  or failed. Off, a click turns it on; otherwise it opens the popover. */
  private remoteBtn(off: boolean): HTMLButtonElement {
    const r = this.c.remote;
    const b = el("button", `chat-remote ${r.state}`);
    b.type = "button";
    b.disabled = off;
    b.setAttribute("aria-label", "Remote Control");
    b.setAttribute("aria-haspopup", "dialog");
    b.setAttribute("aria-expanded", String(!!this.remotePop));
    const words: Record<string, string> = { off: "Remote", connecting: "Remote…", connected: "Remote", failed: "Remote" };
    b.title = r.state === "off" ? "Turn on Remote Control: drive this chat from claude.ai or the Claude app"
      : r.state === "connected" ? "Remote Control is on: link, copy, turn off"
      : r.state === "failed" ? `Remote Control failed${r.detail ? `: ${r.detail}` : ""}`
      : "Remote Control is connecting";
    // A broadcast mark: a dot with two arcs.
    b.append(icon("M6 7.2a1 1 0 1 1 0-.01zM3.9 4.6a3 3 0 0 0 0 4.2M8.1 4.6a3 3 0 0 1 0 4.2M2.4 3.1a5.2 5.2 0 0 0 0 7.2M9.6 3.1a5.2 5.2 0 0 1 0 7.2"), el("span", "", words[r.state] ?? "Remote"));
    b.addEventListener("click", () => {
      if (r.state === "off" || r.state === "failed") {
        if (r.state === "failed" && !this.remotePop) return this.openRemote(b);
        void this.remote(true);
        return;
      }
      if (this.remotePop) this.closeRemote(true);
      else this.openRemote(b);
    });
    return b;
  }

  private openRemote(_from: HTMLElement): void {
    this.remotePop = this.remotePopover();
    this.pillSig = "";
    this.drawPills();
    this.remotePop.querySelector<HTMLButtonElement>(".chat-remote-act:not(:disabled)")?.focus();
    // A click anywhere else closes it.
    const away = (e: MouseEvent) => {
      if (!this.remotePop) return document.removeEventListener("mousedown", away, true);
      const t = e.target as Node;
      if (this.remotePop.contains(t) || (t instanceof Element && t.closest(".chat-remote"))) return;
      document.removeEventListener("mousedown", away, true);
      this.closeRemote(false);
    };
    document.addEventListener("mousedown", away, true);
  }

  /** The popover's content, from Remote Control's state now. */
  private remotePopover(): HTMLElement {
    const r = this.c.remote;
    const pop = el("div", "chat-remote-pop");
    pop.setAttribute("role", "dialog");
    pop.setAttribute("aria-label", "Remote Control");
    const head = el("div", "chat-remote-head");
    head.append(el("span", "", "Remote Control"), el("span", `chat-remote-state ${r.state}`, r.state === "connected" ? "on" : r.state === "failed" ? "failed" : "connecting"));
    pop.append(head);
    if (r.state === "failed") pop.append(el("div", "chat-remote-why", r.detail || "Claude Code refused it"));
    if (r.url) {
      const link = el("div", "chat-remote-url", r.url.replace(/^https:\/\//, ""));
      link.title = r.url;
      pop.append(link);
    }
    const row = el("div", "chat-remote-row");
    const btn = (label: string, go: () => void, disabled = false) => {
      const x = el("button", "chat-remote-act", label);
      x.type = "button";
      x.disabled = disabled;
      x.addEventListener("click", go);
      row.append(x);
      return x;
    };
    btn("Copy link", () => {
      void navigator.clipboard.writeText(r.url).then(() => this.onNote("Remote Control link copied"), () => this.onNote("Could not copy the link"));
      this.closeRemote(true);
    }, !r.url);
    btn("Open", () => {
      void invoke("open_url", { url: r.url }).catch(() => window.open(r.url, "_blank"));
      this.closeRemote(true);
    }, !r.url);
    if (r.state === "failed") btn("Try again", () => {
      this.closeRemote(false);
      void this.remote(true);
    });
    else btn("Turn off", () => {
      this.closeRemote(false);
      void this.remote(false);
    });
    pop.addEventListener("keydown", (e) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      this.closeRemote(true);
    });
    return pop;
  }

  private closeRemote(refocus: boolean): void {
    if (!this.remotePop) return;
    this.remotePop = null;
    this.pillSig = "";
    this.drawPills();
    if (refocus) this.pills.querySelector<HTMLButtonElement>(".chat-remote")?.focus();
  }

  private async remote(enabled: boolean): Promise<void> {
    try {
      await invoke("chat_remote", { surfaceId: this.surface, cwd: this.cwd, enabled });
    } catch (e) {
      this.onNote(String(e));
    }
  }

  private async setting(args: Record<string, string>, then: () => void): Promise<void> {
    try {
      await invoke("chat_set", { surfaceId: this.surface, ...args });
      then();
    } catch (e) {
      this.onNote(String(e));
      // The pill shows what the person picked; the chat kept its own value:
      // redraw the pills from it.
      this.pillSig = "";
    }
    this.drawDock();
  }

  private drawHint(): void {
    const c = this.c;
    const off = c.gone || !this.surface;
    const card = oldestWaiting(c);
    if (!off && card && (this.denying === card || this.other.startsWith(`${card}\n`)) && document.activeElement !== this.box) {
      this.hint.textContent = `↵ ${this.denying === card ? "send reason" : "answer"} · esc cancel`;
      this.hint.title = this.hint.textContent;
      return;
    }
    // The slash menu open: its own keys (↵ picks the row, not send).
    if (!off && !this.slashEl.hidden) {
      this.hint.textContent = "↑↓ choose · ⇥ or ↵ pick · esc close";
      this.hint.title = this.hint.textContent;
      return;
    }
    if (!off && this.cmdMode) {
      this.hint.textContent = "↵ run in the chat's shell · ↑↓ history · ⌫ on empty leaves";
      this.hint.title = `Runs in ${this.cwd || "the chat's folder"}; cd and exports carry to the next command. Claude does not see it unless you send it.`;
      return;
    }
    const stop = c.running ? "esc stop · " : "";
    this.hint.textContent = off ? "" : `${stop}${this.ext.hint?.(c) ?? ""}${c.running ? "↵ queue" : "↵ send"} · ⇧↵ new line`;
    // One line that may end in an ellipsis: the whole of it on hover.
    this.hint.title = this.hint.textContent;
  }

  // ---- below the feed: gone, held, queue, status, composer ----

  /** What the status row's sea shows, as one string: it draws when this
   *  changes. */
  private seaSig(): string {
    const c = this.c;
    if (!c.running) return "";
    const { mates, buoy } = company(c, isInFlight);
    return `${pinnedWaiting(c) ? "waiting" : busyWord(c)} ${mates} ${buoy}`;
  }

  /** The status row's left: the boat, and a sailor's word for what Claude
   *  is doing (chat_model busyWord), over the sea (chat_sea.ts). */
  private drawSea(c: Chat): void {
    if (this.seaFor !== this.surface) {
      this.seaFor = this.surface;
      this.sea.swapped();
    }
    const step = busyStep(c);
    this.sea.update({
      running: c.running,
      waiting: !!pinnedWaiting(c),
      scene: sceneOf(step),
      word: c.running ? busyWord(c, step) : "",
      ...(c.running ? company(c, isInFlight) : { mates: 0, buoy: false }),
      ended: c.lastEnd,
    });
  }

  /** Asleep: two small z's and since when. Still, unlike Working's sea; the
   *  words change only with the day. */
  private drawSleep(c: Chat): void {
    const at = c.running ? null : c.asleep;
    this.sleepS.hidden = at === null;
    if (at === null) return;
    if (!this.sleepS.firstChild) {
      const zz = icon("M1.5 6.5h4l-4 4h4M7.5 1.5h3l-3 3h3");
      zz.classList.add("chat-zz");
      this.sleepS.append(zz, this.sleepW);
      this.sleepS.title = "Claude is stopped to save memory. Your next message starts it again where it left off.";
    }
    const words = sleepWords(at, Date.now());
    if (this.sleepW.textContent !== words) this.sleepW.textContent = words;
  }

  /** The Compact offer. Crew's facts say when the cache goes cold; a hook
   *  writes them as a turn ends, so they are read again on a slow clock,
   *  and only for an idle chat big enough to offer. */
  private drawCompact(c: Chat): void {
    // The turn moves the clock: read it again once it ends.
    if (c.running) this.cacheClock = null;
    const big = !c.running && !c.gone && (c.usage?.context ?? 0) >= COMPACT_FROM && ownChat();
    if (!big) {
      clearInterval(this.cacheTimer);
      this.cacheTimer = 0;
    } else if (!this.cacheTimer) {
      this.cacheTimer = window.setInterval(() => void this.readCache(), 15_000);
      void this.readCache();
    }
    const offer = big ? compactOffer(c, this.cacheClock, Date.now()) : null;
    this.setCompactHidden(!offer);
    if (!offer) return;
    if (this.compactW.textContent !== offer.words) this.compactW.textContent = offer.words;
    this.compactEl.title = offer.title;
  }

  private async readCache(): Promise<void> {
    if (isWindowHidden()) return;
    const session = this.session();
    const got = session ? await invoke<CacheClock | null>("chat_cache", { session }).catch(() => null) : null;
    if (session !== this.session() || !this.cacheTimer) return;
    this.cacheClock = got;
    this.drawCompact(this.c);
  }

  private drawDock(): void {
    // A chat swapping in has its dock covered until reveal() draws it: a half-replayed one would flip through states ahead of its feed.
    if (this.holdTo !== null) return;
    const c = this.c;
    this.drawPin();
    this.drawBand();
    // Gone: the chat has no claude until it is resumed.
    this.gone.hidden = !c.gone || !this.surface;
    if (!this.gone.hidden) {
      const b = el("button", "sheet-btn primary chat-resume", this.resuming ? "Resuming…" : "Resume");
      b.type = "button";
      b.disabled = this.resuming;
      b.title = c.session ? `claude --resume ${c.session}, in this pane` : "Start this chat's claude again";
      b.addEventListener("click", () => void this.resume());
      this.gone.replaceChildren(el("span", "", "This chat's claude has stopped."), b);
    }
    // An older relay: the app speaks a newer protocol. A restart resumes
    // the same session under the app's relay, so it waits for a quiet chat.
    this.old.hidden = !oldRelay(c) || !this.surface;
    if (!this.old.hidden) {
      const quiet = settled(c);
      const b = el("button", "sheet-btn chat-restart", this.resuming ? "Restarting…" : "Restart");
      b.type = "button";
      b.disabled = this.resuming || !quiet;
      b.title = quiet ? "Stop this chat's relay and resume the same session under the app's" : "Once Claude is idle and no card waits";
      b.addEventListener("click", () => void this.restart());
      this.old.replaceChildren(el("span", "", quiet ? "This chat runs an older relay than the app." : "This chat runs an older relay than the app: restart it once Claude is idle."), b);
    }
    // The plugins' chips (the studio's news): beside the queue, above the box.
    const parts = this.surface && !c.gone ? (this.ext.dockParts?.(c) ?? []) : [];
    if (parts.length || this.extDock.childNodes.length) this.extDock.replaceChildren(...parts);
    this.extDock.hidden = !parts.length;
    // The queue: each message waiting, with a way to take it out, and after
    // a Stop a way to send it.
    const line = heldLine(c.queue);
    const heldN = c.queue.filter((q) => q.held).length;
    if (heldN > (this.heldSeen.get(this.surface) ?? 0)) this.queueHidden.delete(this.surface);
    this.heldSeen.set(this.surface, heldN);
    const hide = this.queueHidden.has(this.surface);
    this.held.hidden = !line || hide;
    this.held.textContent = line;
    this.queueEl.hidden = !c.queue.length || hide;
    this.qToggle.hidden = !c.queue.length;
    this.qToggle.classList.toggle("held", !!line);
    this.qToggle.setAttribute("aria-expanded", String(!hide));
    this.qToggle.title = hide ? "Show the queued messages" : "Hide the queued messages: they still send in turn";
    this.qToggle.replaceChildren(document.createTextNode(queueCount(c.queue)), icon(hide ? "M3 7.5 6 4.5l3 3" : "M3 4.5 6 7.5l3-3"));
    // Built again only when it changes: a running turn draws the dock many
    // times a second, and a button swapped mid-press loses its click.
    const qSig = JSON.stringify([this.surface, transport().kind, c.queue.map((q) => [q.id, q.text, !!q.held, canEditQueued(q)])]);
    if (qSig !== this.queueSig) this.queueEl.replaceChildren(
      ...c.queue.map((q) => {
        const chip = el("div", `chat-q${q.held ? " held" : ""}`);
        chip.dataset.id = q.id;
        chip.append(el("span", "chat-q-t", q.text));
        if (q.held) {
          const go = el("button", "chat-q-send", "Send");
          go.type = "button";
          go.title = "Send this message now";
          go.addEventListener("click", () => void this.op("chat_send_now", { id: q.id }));
          chip.append(go);
        }
        if (canEditQueued(q) && ownChat()) {
          const edit = el("button", "chat-q-edit", "Edit");
          edit.type = "button";
          edit.title = "Take this message back into the box to change it";
          edit.addEventListener("click", () => void this.editQueued(q.id, q.text));
          chip.append(edit);
        }
        const x = el("button", "chat-q-x");
        x.type = "button";
        x.title = "Take this message out of the queue";
        x.setAttribute("aria-label", x.title);
        x.append(icon("M3 3l6 6M9 3 3 9"));
        x.addEventListener("click", () => void this.op("chat_cancel", { id: q.id }));
        chip.append(x);
        return chip;
      }),
    );
    this.queueSig = qSig;
    // What the session is doing, the plugins' lines, and the last turn's use.
    this.drawSea(c);
    this.busy = this.seaSig();
    this.drawSleep(c);
    this.drawCompact(c);
    this.plugsEl.replaceChildren(
      ...Object.entries(c.lines).map(([p, t]) => {
        const s = el("span", "chat-line plug", t);
        s.title = `${p}: ${t}`;
        return s;
      }),
    );
    // The gauges keep to the row's right end, so the Working word changing
    // on the left never moves them.
    const gauges: Node[] = [];
    if (c.background) gauges.push(stackPart(c.background));
    const ctx = contextGauge(c.usage);
    if (ctx) gauges.push(ringPart(ctx.frac, ctx.label, ctx.title, ctx.warn));
    else if (c.usage) {
      const u = el("span", "chat-line", `${tokens(c.usage.input)} in · ${tokens(c.usage.output)} out`);
      u.title = `The last turn: ${c.usage.input.toLocaleString()} tokens in, ${c.usage.output.toLocaleString()} out`;
      gauges.push(u);
    }
    gauges.push(...(this.ext.status?.(c) ?? []));
    this.gaugesEl.replaceChildren(...gauges);
    // The cat sits beside the gauges, not on them.
    if (c.running || this.sea.busy()) this.sea.cat.el.style.setProperty("--gauges", `${this.gaugesEl.offsetWidth + 8}px`);
    // The composer: off while the chat is gone; Enter queues while a turn runs.
    const off = c.gone || !this.surface;
    this.box.disabled = off;
    this.sendBtn.disabled = off || this.sending;
    const verb = c.running ? "Queue" : "Send";
    this.sendBtn.title = `${verb} (↵)`;
    this.sendBtn.setAttribute("aria-label", verb);
    // While a turn runs, the box says what Enter does with its text. The
    // rest of the time the placeholder is chat_turns' (a suggestion).
    // While a card waits, an empty box's digits answer it, so the box says so.
    const own = this.box.placeholder === QUEUE_PH || this.box.placeholder === this.cardPh;
    const waits = c.pending.get(oldestWaiting(c) ?? "");
    const say = waits && !this.cmdMode ? cardSay(waits) : c.running ? QUEUE_PH : "";
    if (waits && say) this.cardPh = say;
    if (say && this.box.placeholder !== say) this.box.placeholder = say;
    else if (!say && own) this.box.placeholder = this.idleSay();
    if (!this.cmdMode) this.box.setAttribute("aria-label", waits ? `${this.idleSay()}. ${say}` : this.idleSay());
    this.drawSend();
    this.drawPills();
    this.drawHint();
    this.syncFloatHidden();
    // Nothing left over the feed: no room to keep, in this same frame (a
    // frame late, a message just sent landed high and dropped).
    if ([...this.floatEl.children].every((e) => e === this.latest || (e as HTMLElement).hidden)) {
      this.feed.style.setProperty("--chat-float-h", "0px");
      // The shorter feed moves its scroll up; that is not the person leaving
      // its end, so follow on.
      if (this.pinned && this.holdTo === null) this.stickToEnd();
    }
  }

  private setPinHidden(hidden: boolean): void {
    this.pinEl.hidden = hidden;
    this.el.classList.toggle("has-pin", !hidden);
    this.dock.classList.toggle("has-pin", !hidden);
  }

  private setBandHidden(hidden: boolean): void {
    this.bandEl.hidden = hidden;
    this.dock.classList.toggle("has-band", !hidden);
  }

  private setCompactHidden(hidden: boolean): void {
    this.compactEl.hidden = hidden;
    this.statusEl.classList.toggle("has-compact", !hidden);
  }

  private syncFloatHidden(): void {
    const anyShown = [...this.floatEl.children].some((e) => !(e as HTMLElement).hidden);
    this.floatEl.hidden = !anyShown;
  }

  /** Send quiets while there is nothing to send (no text, no image); it
   *  stays enabled, so a press still lands on the button and does nothing. */
  private drawSend(): void {
    this.sendBtn.classList.toggle("empty", !this.box.value.trim() && (this.cmdMode || !this.el.querySelector(".turn-chip.image, .turn-chip.video")));
    this.sendBtn.title = this.cmdMode ? "Run in the chat's shell (↵)" : "";
    this.promptEng.sync();
  }

  // ---- command mode ----

  /** Turn command mode on or off: the composer runs what is typed in the
   *  chat's shell, with a $ before it. */
  private setCmd(on: boolean): void {
    this.cmdMode = on;
    this.el.classList.toggle("cmd-mode", on);
    this.cmdBtn.replaceChildren();
    if (on) this.cmdBtn.append(document.createTextNode("$"));
    else this.cmdBtn.append(icon(GLYPH.shell));
    this.cmdBtn.setAttribute("aria-pressed", String(on));
    this.cmdBtn.setAttribute("aria-label", on ? "Command mode on: leave it" : "Command mode: run a command in the chat's shell");
    this.cmdBtn.title = on ? "Leave command mode (⌫ on an empty line)" : "Command mode: run a command in the chat's shell (type ! first)";
    const where = this.cwd ? this.cwd.replace(/\/+$/, "").split("/").pop() : "";
    this.box.placeholder = on ? `Run a command${where ? ` in ${where}` : ""}` : this.idleSay();
    this.box.setAttribute("aria-label", on ? "Command for the chat's shell" : this.idleSay());
    this.box.spellcheck = !on;
    this.box.autocapitalize = on ? "off" : "sentences";
    this.shell.history.reset();
    if (on) {
      this.slash = null;
      this.drawSlash();
    }
    this.drawSend();
    this.drawHint();
  }

  /** Command mode's keys: `!` first turns it on (as Claude Code's bash
   *  mode), ⌫ on an empty line or Escape turns it off, ↑ and ↓ walk the
   *  history. True when the key was taken. */
  private cmdKey(e: KeyboardEvent): boolean {
    if (e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return false;
    if (!this.cmdMode) {
      if (e.key === "!" && this.box.value === "" && !this.box.disabled) {
        e.preventDefault();
        this.setCmd(true);
        return true;
      }
      return false;
    }
    if ((e.key === "Backspace" && this.box.value === "") || e.key === "Escape") {
      e.preventDefault();
      this.setCmd(false);
      return true;
    }
    if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !this.box.value.includes("\n")) {
      const v = this.shell.history.step(e.key === "ArrowUp" ? -1 : 1, this.box.value);
      if (v === null) return false;
      e.preventDefault();
      this.box.value = v;
      this.box.setSelectionRange(v.length, v.length);
      this.grow();
      this.drawSend();
      return true;
    }
    return false;
  }

  /** Run what the composer holds in the chat's shell. */
  private async runCmd(): Promise<void> {
    const cmd = this.box.value.trim();
    if (!cmd || this.sending) return;
    const at = this.surface;
    this.sendingIn.add(at);
    this.shell.history.add(cmd);
    this.toEnd();
    const ok = await this.shell.run(cmd);
    this.sendingIn.delete(at);
    // A refusal (the shell is busy) keeps the command to try again.
    if (ok) this.tookFrom(at, cmd);
  }

  /** `text` went from chat `at`'s box: it leaves the box, or the draft kept
   *  for it when another chat shows by now. One edited since stays; of a
   *  `message` with more typed after it, the rest does. */
  private tookFrom(at: string, text: string, message = false): void {
    const rest = (v: string) => (v.trim() === text.trim() ? "" : message && v.startsWith(text) ? v.slice(text.length).replace(/^\s+/, "") : v);
    if (at === this.surface) {
      this.box.value = rest(this.box.value);
      this.grow();
      this.drawSend();
      return;
    }
    const left = rest(this.drafts.get(at) ?? "");
    if (left) this.drafts.set(at, left);
    else this.drafts.delete(at);
  }

  /** Put `cmd` in the composer in command mode, to edit and run. */
  command(cmd: string): void {
    if (this.box.disabled) return this.onNote("This chat has ended: start a new chat to run commands in it.");
    this.setCmd(true);
    this.box.value = cmd;
    this.grow();
    this.drawSend();
    this.box.focus();
    this.box.setSelectionRange(cmd.length, cmd.length);
  }

  /** An entry placed outside a relay line (a run the page keeps): draw it. */
  private touch(key: string): void {
    this.dirty.add(key);
    if (!this.frame) this.frame = requestAnimationFrame(() => this.flush());
  }

  private grow(): void {
    this.box.style.height = "auto";
    this.box.style.height = `${Math.min(this.box.scrollHeight, 200)}px`;
  }

  /** /voyage: with a name, this chat's session feeds that voyage (made if
   *  the name is new), and the toast offers Undo; with none, the voyages are
   *  listed in a note. */
  private async voyageCmd(name: string, text: string): Promise<void> {
    const at = this.surface;
    const session = this.c.session ?? "";
    const clear = () => this.tookFrom(at, text);
    try {
      const list = await invoke<Listed[]>("voyage_list");
      if (!name) {
        clear();
        return this.onNote(listNote(list));
      }
      if (!session) return this.onNote("/voyage needs this chat's session: send a first prompt, then try again.");
      const had = findVoyage(list, name);
      const v = had ?? (await invoke<Listed>("voyage_new", { title: name }));
      let f: { new: boolean; since: string; stopped: string | null };
      try {
        f = await invoke<{ new: boolean; since: string; stopped: string | null }>("voyage_feed", { slug: v.slug, kind: "session", value: session });
      } catch (e) {
        // A voyage made only for this feed is no use without it.
        if (!had) await invoke("voyage_unmake", { slug: v.slug }).catch(() => undefined);
        throw e;
      }
      clear();
      const said = feedSaid(v.title, !had, f.new);
      // Said once: the app's toast with its Undo when there is one to undo,
      // else the note under the composer.
      if (had && !f.new) this.onNote(said);
      if (!had) this.onUndoable(said, async () => {
        await invoke("voyage_unmake", { slug: v.slug, feedKind: "session", feedValue: session });
        return `Undone: ${v.title} is gone`;
      });
      else if (f.new) this.onUndoable(said, async () => {
        await invoke("voyage_unfeed", { slug: v.slug, kind: "session", value: session, since: f.since, stopped: f.stopped });
        return `Undone: this chat no longer feeds ${v.title}`;
      });
    } catch (e) {
      this.onNote(`/voyage: ${String(e)}`);
    }
  }

  private async send(): Promise<void> {
    if (this.unknown()) {
      this.sendLater = { surface: this.surface, text: this.box.value, cmd: this.cmdMode };
      return;
    }
    const at = this.surface;
    if (this.cmdMode) return this.runCmd();
    const text = this.box.value;
    if (this.sending || this.box.disabled) return;
    const more = this.ext.attachments?.() ?? null;
    if (!text.trim() && !more && !this.el.querySelector(".turn-chip.video")) return;
    const route = more ? { kind: "send" as const, name: "", args: "" } : slashRoute(this.c, text);
    if (route.kind === "terminal") {
      if (this.c.running || this.c.pending.size) {
        this.onNote(`/${route.name} runs in a terminal: send it once Claude is idle and no card waits.`);
        return;
      }
      this.box.value = "";
      this.grow();
      this.onTerminal(text.trim());
      return;
    }
    if (route.kind === "bosun" && this.aside.available()) {
      // A side question: the Bosun answers it, and Claude never sees it.
      if (!route.args) {
        this.onNote("/btw takes a question: /btw who else is editing this file?");
        return;
      }
      this.sendingIn.add(at);
      this.drawDock();
      this.toEnd();
      if (await this.aside.ask(route.args)) this.tookFrom(at, text);
      this.sendingIn.delete(at);
      this.drawDock();
      return;
    }
    if (route.kind === "voyage" && ownChat()) {
      // Never Claude's: the app ties this chat's session to a voyage.
      void this.voyageCmd(route.args, text);
      return;
    }
    if (route.kind === "rename" && ownChat()) {
      // Never Claude's: renames this workspace in the app (sticky across branches).
      if (this.box.value === text) this.box.value = "";
      this.grow();
      if (!this.cwd) {
        this.onNote("Couldn't rename: this pane has no workspace folder.");
        return;
      }
      if (!route.args) {
        void promptRenameWorkspace(this.cwd, "");
        return;
      }
      void invoke<string>("workspace_rename", { ws: this.cwd, title: route.args }).then(
        (saved) => this.onNote(`Renamed workspace to ${saved}`),
        (e) => this.onNote(`Couldn't rename workspace: ${String(e)}`),
      );
      return;
    }
    if (route.kind === "pill") {
      // A bare picker command: its picker is the composer's pill.
      const label = route.name === "model" ? "Model" : "Effort";
      const pill = this.pills.querySelector<HTMLElement>(`[aria-label="${label}"]`);
      this.box.value = "";
      this.grow();
      if (pill) {
        pill.focus();
        this.onNote(`/${route.name}: pick it in the ${label.toLowerCase()} pill below the box`);
        return;
      }
    }
    this.sendingIn.add(at);
    this.drawDock();
    const cwd = this.cwd;
    try {
      this.toEnd();
      await invoke("chat_send", { surfaceId: at, text: this.ext.compose ? this.ext.compose(text) : text, sender: null, ...(more ?? {}) });
      this.ext.sent?.(at);
      // /color also gives the workspace that color, once claude has it: the
      // Dock, the board and VS Code wear it.
      if (route.kind === "color") {
        void invoke("chat_color", { cwd, name: route.args.split(/\s+/)[0] }).catch((e) => this.onNote(`The workspace kept its color: ${String(e)}`));
      }
      // Cleared only once the relay took it: a refusal keeps the text.
      this.tookFrom(at, text, true);
      this.promptEng.clearHistory(at);
    } catch (e) {
      this.onNote(String(e));
    }
    this.sendingIn.delete(at);
    this.drawDock();
  }

  /** Send `text` as the person's turn, not through the box (what the
   *  person typed there stays). Rejects with the relay's refusal. */
  private async say(surface: string, text: string): Promise<void> {
    if (!surface) throw new Error("This chat has ended");
    if (surface === this.surface) {
      if (this.box.disabled) throw new Error("This chat has ended");
      this.toEnd();
    }
    await invoke("chat_send", { surfaceId: surface, text, sender: null });
  }

  private async op(cmd: string, args: Record<string, unknown>): Promise<void> {
    try {
      await invoke(cmd, { surfaceId: this.surface, ...args });
    } catch (e) {
      this.onNote(String(e));
    }
  }

  private async restart(): Promise<void> {
    if (this.resuming || !settled(this.c)) return;
    this.resuming = true;
    this.drawDock();
    const at = this.surface;
    try {
      await invoke("chat_restart", { surfaceId: at, cwd: this.cwd });
    } catch (e) {
      this.onNote(String(e));
      if (at !== this.surface) return;
      this.resuming = false;
      this.drawDock();
      return;
    }
    if (at === this.surface) this.attach(Date.now() + RETRY_FOR_MS);
  }

  private async resume(): Promise<void> {
    if (this.resuming) return;
    this.resuming = true;
    this.drawDock();
    const at = this.surface;
    try {
      await invoke("chat_resume", { surfaceId: at, cwd: this.cwd });
    } catch (e) {
      // A relay that answers after all, or a claude still starting in the
      // pane: attach to it.
      if (!/still run/.test(String(e))) {
        this.onNote(String(e));
        if (at !== this.surface) return;
        this.resuming = false;
        this.drawDock();
        return;
      }
    }
    // Another chat shows by now: showing this one again attaches to it.
    if (at === this.surface) this.attach(Date.now() + RETRY_FOR_MS);
  }
}
