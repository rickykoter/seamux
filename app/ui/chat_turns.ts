// a chat pane's turn extras in the chat view, through chat.ts's ChatExt seam: the
// diff card under each turn that changed files, its picker (the turn,
// uncommitted, the branch, one commit) and Review in Lookout; comments on
// a diff's lines, which wait in the composer as chips and go with the next
// message; and Revert (with Undo) of a turn's files. The state is
// chat_turns_model.ts; the git work is chat_turns_app.rs's.
import { convertFileSrc, invoke, listen, onDrop, openMedia, openPage, openVisual, transport } from "./chat_transport";
import type { ChatExt, ChatHost } from "./chat";
import { settled, type Chat, type ExtItem, type Tool } from "./chat_model";
import {
  chipLabel, commentOn, diffArgs, effortName, imagesLine, imageWhyNot, parsePatch, pasteNeedsClip, pastePrefersImage, rangeText, reviewTitle, sizeText, snapNote, snapOf,
  stashKey, stashLabel, stashPush, stashRead, statLine, steerKey, withChips, EFFORTS, FILE_LINES, IMAGES_MAX, IMAGE_TYPES, SCOPES, STASH_KEY,
  atQuery, dropAt, refMatches, suggestKey, usageOfEvent, usageOfLimits, usageParts, REF_KINDS, USAGE_WARN,
  visualGone, visualHeight, visualOf, visualSlug, type Visual, agentPath, chartNewsLine, type ChartNews,
  type Ref, type Usage, type Chip, type Commit, type DiffAnswer, type FilePatch, type Scope, type Snap, type Stashed,
} from "./chat_turns_model";
import { piePart } from "./chat_glyphs";
import "./chat_turns.css";

const SVG = "http://www.w3.org/2000/svg";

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

function button(cls: string, text: string, k: string, title = ""): HTMLButtonElement {
  const b = el("button", cls, text);
  b.type = "button";
  b.dataset.k = k;
  if (title) b.title = title;
  return b;
}

/** Two files, one over the other, with a plus and a minus. */
const DIFF_ICON = "M2.5 1.5h5l2 2v7h-7zM4.5 5h3M6 3.5v3M4.5 8.5h3";
/** A lens over lines: lookout. */
const LOOK_ICON = "M5 2a3 3 0 1 1 0 6 3 3 0 0 1 0-6zM7.2 7.2 10 10";
/** An arrow turning back: revert. */
const BACK_ICON = "M4 2.5 1.5 5 4 7.5M1.5 5h5.5a3 3 0 0 1 0 6H5";
/** A speech bubble: a comment. */
const NOTE_ICON = "M2 2.5h8v5.5H5.5L3 10V8H2z";
/** A cross: take it out. */
const X_ICON = "M3 3l6 6M9 3 3 9";
/** A picture: a frame, a hill and a sun. */
const AT_ICON = "M8 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0zM8 6v1a1.5 1.5 0 0 0 3 0V6a5 5 0 1 0-2 4";
/** How long an @ menu's list is kept before chat_refs is asked again. */
const REFS_FOR_MS = 30_000;
const IMG_ICON = "M1.5 2.5h9v7h-9zM1.5 8l3-3 2.5 2.5L8.5 6l2 2M8 4.2h.01";
const VIDEO_ICON = "M1.5 2.5h9v7h-9zM4.8 4.2 8.2 6 4.8 7.8z";

/** An image waiting to go with the next message. */
type Img = { id: string; name: string; media_type: string; size: number; data: string };

/** One diff card's state, kept across redraws. */
type Card = {
  scope: Scope; commit: string; answer: DiffAnswer | null; loading: boolean; error: string; reviewing: boolean; commits: Commit[];
  /** The card has been on screen: it stays while a scope loads. */
  shown: boolean;
  /** Answers that do not move (the turn's, a commit's), by scope and commit. */
  kept: Map<string, DiffAnswer>;
  /** The turn's files are reverted: Undo revert is offered. */
  reverted: boolean;
  /** A revert or its undo is being asked about (confirm) or done (busy). */
  confirm: "" | "revert" | "undo";
  busy: boolean;
  /** Whether the file list below the header is expanded (collapsed at start). */
  open: boolean;
};

/** Lines picked in one file of one card, from i to j (either order). */
type Sel = { key: string; path: string; i: number; j: number; commenting: boolean; text: string };

/** Diffs asked of the app at once, at most: a long chat's replay draws a
 *  card per turn. */
const AT_ONCE = 2;

const isCode = (t: string) => t === "add" || t === "del" || t === "ctx";

const VISUAL_ICON = "M1.5 10.5h9M2.5 8.5v-2M5 8.5v-5M7.5 8.5v-3.5M10 8.5v-6";
/** A chart, as chat_cards.ts draws it. */
const CHART_ICON = "M2 10V6.5M5 10V3M8 10V5M10.5 10H1.5";
/** How long the news waits after the last hub:charts before it asks again. */
const NEWS_SETTLE_MS = 600;
/** A chat pane's studio news: the last peek, when it was asked, what the
 *  person dismissed (newsSig), and words claimed but not sent (`unsent`). */
type NewsState = { surface: string; cwd: string; tick: number; n: ChartNews | null; dismissed: string; sending: boolean; asking: boolean; unsent: string };

/** One visual card, kept across redraws so its frame is not rebuilt: what
 *  it was drawn from, its parts, the served page's URL and its height. */
type VisCard = {
  sig: string; el: HTMLElement; word: HTMLElement; body: HTMLElement; frame: HTMLIFrameElement | null; src: HTMLElement | null;
  srcBtn: HTMLButtonElement; fullBtn: HTMLButtonElement; url: string; h: number; source: boolean;
  /** Keep the HTML in the app again and load it (the app's list is short). */
  put: () => void;
  /** Put again after a gone page once only, so a failing put cannot loop. */
  again: boolean;
};

/** Visual cards kept while off screen; past this, the ones not shown go. */
const VISUALS_KEPT = 200;

export function chatTurns(host: ChatHost): ChatExt {
  const cards = new Map<string, Card>();
  /** Visual cards by tool entry key. */
  const visuals = new Map<string, VisCard>();
  /** The chart each visual was kept as, by tool entry key. */
  const kept = new Map<string, string>();
  /** The studio's news for each chat pane (chartroom news, a peek): what
   *  the chip says, and what the person dismissed. */
  const news = new Map<string, NewsState>();
  // A comment in the studio (or a claim) moves the news: the next draw asks again.
  let newsTick = 0;
  let newsLater = 0;
  void listen("hub:charts", () => {
    // A burst (a version's panes, a reply and its status) asks once.
    window.clearTimeout(newsLater);
    newsLater = window.setTimeout(() => {
      newsTick++;
      host.dock();
    }, NEWS_SETTLE_MS);
  }).catch(() => {});
  // A visual's page says its height; the card whose frame sent it takes it.
  // The app no longer keeps a page: the card puts it again.
  window.addEventListener("message", (e) => {
    const gone = visualGone(e.data);
    const h = gone ? null : visualHeight(e.data);
    if (!gone && h === null) return;
    for (const v of visuals.values()) {
      if (!v.frame || v.frame.contentWindow !== e.source) continue;
      if (gone) {
        if (!v.again) {
          v.again = true;
          v.put();
        }
      } else if (h !== null) {
        v.h = h;
        // Drawn: a later eviction may put it again.
        v.again = false;
        v.frame.style.height = `${h}px`;
      }
    }
  });
  /** Files the person opened, as "entry key\npath". */
  const opened = new Set<string>();
  let surface = "";
  let busy = 0;
  const waiting: (() => void)[] = [];
  let sel: Sel | null = null;
  /** Each chat's chips, kept while another chat shows. */
  const chipsOf = new Map<string, Chip[]>();
  let chips: Chip[] = [];
  let serial = 0;
  /** The text last sent with chips: they leave once the relay has it. */
  let sentWith = "";
  /** The chips that went into sentWith. */
  let sentChips: Chip[] = [];
  /** Whether a revert could go, as the cards last drew it. */
  let quiet = "";
  /** Each chat's waiting images, kept while another chat shows. */
  const imgsOf = new Map<string, Img[]>();
  let imgs: Img[] = [];
  /** The stash list under the box: open, and its picked row. */
  let stashOpen = false;
  let stashAt = 0;
  const stashEl = el("div", "turn-stash");
  stashEl.id = "turn-stash";
  stashEl.hidden = true;
  const toast = el("p", "turn-toast");
  toast.setAttribute("role", "status");
  toast.hidden = true;
  let toastTimer = 0;
  const effortSel = el("select", "chat-pill turn-effort");
  effortSel.setAttribute("aria-label", "Effort");
  effortSel.title = "How hard Claude thinks on the turns that follow";
  effortSel.dataset.k = "turn-effort";
  const attachBtn = button("chat-pill turn-attach", "", "turn-attach", "Attach images (or paste with ⌘V, or drop them on the chat)");
  attachBtn.append(icon(IMG_ICON), document.createTextNode("Image"));
  const fileIn = el("input");
  fileIn.type = "file";
  fileIn.accept = IMAGE_TYPES.join(",");
  fileIn.multiple = true;
  fileIn.hidden = true;
  let wired = false;
  /** The images the send in flight carries, and its chat. */
  let going: { from: string; imgs: Img[] } | null = null;
  /** An effort change claude has not acknowledged: its request and level. */
  let effortAsk: { from: string; id: string; level: string } | null = null;
  /** claude's suggested next prompt, per chat; shown as the placeholder. */
  const suggOf = new Map<string, string>();
  /** The five-hour window per chat, and whether a rate_limit event said it. */
  const usageOf = new Map<string, { u: Usage | null; live: boolean }>();
  /** chat_refs' answer per folder (the call itself while it runs), and when
   *  it was asked. */
  const refsOf = new Map<string, { at: number; refs: Promise<Ref[]> }>();
  /** The @ menu: the word it is for, its rows and the picked one. */
  let atMenu: { from: number; q: string; rows: Ref[]; at: number } | null = null;
  const atEl = el("div", "turn-at");
  atEl.id = "turn-at";
  atEl.hidden = true;
  atEl.setAttribute("role", "listbox");
  atEl.setAttribute("aria-label", "Plans, reviews, charts, PRs and sessions: Enter or Tab adds one");
  const chipsEl = el("div", "turn-chips");
  chipsEl.setAttribute("role", "list");
  chipsEl.setAttribute("aria-label", "Goes with your next message");
  chipsEl.hidden = true;

  /** The chips sit in the composer, above the box. */
  const mount = () => {
    const row = host.box.parentElement;
    if (row && !chipsEl.isConnected) row.parentElement?.insertBefore(chipsEl, row);
    if (row && !stashEl.isConnected) row.parentElement?.insertBefore(stashEl, chipsEl);
    if (row && !toast.isConnected) row.parentElement?.insertBefore(toast, stashEl);
    if (row && !atEl.isConnected) row.parentElement?.insertBefore(atEl, toast);
    if (!fileIn.isConnected) attachBtn.after(fileIn);
    if (wired) return;
    wired = true;
    const dropTarget = host.box.closest<HTMLElement>(".chat-view") ?? host.box.closest<HTMLElement>("form");
    const isOtherEditable = (t: EventTarget | null) =>
      t instanceof HTMLElement && t !== host.box && (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t.isContentEditable);
    const clipboardImageFiles = (d: DataTransfer | null): File[] => {
      if (!d) return [];
      const fromFiles = [...d.files].filter((f) => f.type.startsWith("image/"));
      if (fromFiles.length) return fromFiles;
      const out: File[] = [];
      for (const it of [...d.items]) {
        if (it.kind === "file" && it.type.startsWith("image/")) {
          const f = it.getAsFile();
          if (f) out.push(f);
        }
      }
      return out;
    };
    // Images by paste (clipboard-aware in the app via NSPasteboard, HTML5
    // fallback on guest pages), by drop on the chat pane, or from Image pill.
    host.box.addEventListener("paste", (e) => {
      const d = e.clipboardData;
      if (transport().kind === "app") {
        const types = [...(d?.types ?? [])];
        const items = [...(d?.items ?? [])].map((i) => ({ kind: i.kind, type: i.type }));
        const plain = d?.getData("text/plain") ?? "";
        const html = d?.getData("text/html") ?? "";
        if (!pasteNeedsClip(types, items, plain.length > 0)) return;
        e.preventDefault();
        void pasteClip(true, pastePrefersImage(plain, html));
        return;
      }
      const files = clipboardImageFiles(d);
      if (!files.length) return;
      e.preventDefault();
      void addFiles(files);
    });
    // Pasting an image while focused on the chat feed (not another input)
    // attaches it to the composer and focuses the box.
    dropTarget?.addEventListener("paste", (e) => {
      if (e.target === host.box || isOtherEditable(e.target) || host.box.disabled) return;
      const d = e.clipboardData;
      if (transport().kind === "app") {
        const types = [...(d?.types ?? [])];
        const items = [...(d?.items ?? [])].map((i) => ({ kind: i.kind, type: i.type }));
        const plain = d?.getData("text/plain") ?? "";
        if (!pasteNeedsClip(types, items, plain.length > 0)) return;
        e.preventDefault();
        void pasteClip(false, true);
        return;
      }
      const files = clipboardImageFiles(d);
      if (!files.length) return;
      e.preventDefault();
      void addFiles(files);
      host.box.focus();
    });
    // On macOS WKWebView, Cmd+V on a non-editable element (like the feed) may
    // not fire a DOM paste event; catch it on keydown and check the pasteboard.
    dropTarget?.addEventListener("keydown", (e) => {
      if (transport().kind !== "app" || e.defaultPrevented || e.isComposing || host.box.disabled) return;
      if (e.target === host.box || isOtherEditable(e.target)) return;
      if (!(e.metaKey || e.ctrlKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== "v") return;
      e.preventDefault();
      void pasteClip(false, true);
    });
    // Native OS file drops in the Tauri desktop app (Tauri intercepts drag-drop
    // before HTML5 DOM events fire).
    void onDrop((ev) => {
      const target = dropTarget;
      if (!target || !target.isConnected || target.offsetParent === null || document.hidden || host.box.disabled) {
        target?.classList.remove("turn-drop");
        return;
      }
      if (ev.type === "leave") {
        target.classList.remove("turn-drop");
        return;
      }
      const r = target.getBoundingClientRect();
      const inside = ev.x >= r.left && ev.x < r.right && ev.y >= r.top && ev.y < r.bottom;
      target.classList.toggle("turn-drop", (ev.type === "enter" || ev.type === "over") && inside);
      if (ev.type === "drop" && inside && ev.paths.length) {
        if (host.takeDrop(ev.x, ev.y, ev.paths)) return;
        void addPaths(ev.paths);
        host.box.focus();
      }
    }).catch(() => {});
    // HTML5 drag-and-drop fallback for the guest web page / browser.
    dropTarget?.addEventListener("dragover", (e) => {
      if (host.box.disabled || !e.dataTransfer?.types.includes("Files")) return;
      e.preventDefault();
      dropTarget.classList.add("turn-drop");
    });
    dropTarget?.addEventListener("dragleave", (e) => {
      if (!dropTarget.contains(e.relatedTarget as Node | null)) dropTarget.classList.remove("turn-drop");
    });
    dropTarget?.addEventListener("drop", (e) => {
      dropTarget.classList.remove("turn-drop");
      if (host.box.disabled) return;
      const files = [...(e.dataTransfer?.files ?? [])];
      if (!files.length) return;
      e.preventDefault();
      void addFiles(files);
      host.box.focus();
    });
    attachBtn.addEventListener("click", () => fileIn.click());
    fileIn.addEventListener("change", () => {
      void addFiles([...(fileIn.files ?? [])]);
      fileIn.value = "";
    });
    effortSel.addEventListener("change", () => void setEffort(effortSel.value));
    // The stash list follows the box: typing or leaving it closes the list.
    host.box.addEventListener("input", () => stashOpen && closeStash());
    host.box.addEventListener("blur", () => stashOpen && closeStash());
    // The @ menu follows the word the caret is in.
    host.box.addEventListener("input", () => void drawAt());
    host.box.addEventListener("blur", () => closeAt());
    // A row takes a click without the box losing focus first.
    atEl.addEventListener("mousedown", (e) => e.preventDefault());
  };

  // ---- the suggestion: claude's predicted next prompt, after a turn ----

  const showSugg = () => {
    const s = suggOf.get(surface) ?? "";
    host.box.placeholder = s || "Message Claude";
    host.box.dataset.suggestion = s ? "1" : "";
  };

  const setSugg = (s: string) => {
    if (s) suggOf.set(surface, s);
    else suggOf.delete(surface);
    showSugg();
    host.dock();
  };

  // ---- the @ menu: this worktree's plans, reviews, charts, PRs, sessions ----

  const closeAt = () => {
    if (!atMenu && atEl.hidden) return;
    atMenu = null;
    atEl.hidden = true;
    atEl.replaceChildren();
    host.box.removeAttribute("aria-activedescendant");
    host.box.removeAttribute("aria-controls");
  };

  const refsFor = (cwd: string): Promise<Ref[]> => {
    const kept = refsOf.get(cwd);
    if (kept && Date.now() - kept.at < REFS_FOR_MS) return kept.refs;
    // Kept from the moment it is asked: typing on while it runs asks once.
    const refs = invoke<Ref[]>("chat_refs", { cwd }).catch((e) => {
      say(`@ list: ${e}`);
      refsOf.delete(cwd);
      return [] as Ref[];
    });
    refsOf.set(cwd, { at: Date.now(), refs });
    return refs;
  };

  const drawAt = async () => {
    const box = host.box;
    const w = document.activeElement === box ? atQuery(box.value, box.selectionStart ?? box.value.length) : null;
    const c = host.chat();
    if (!w || !c.cwd) return closeAt();
    const mine = surface;
    const refs = await refsFor(c.cwd);
    // The box moved on while the list came: the newest input draws it.
    const now = document.activeElement === box ? atQuery(box.value, box.selectionStart ?? box.value.length) : null;
    if (mine !== surface || !now || now.from !== w.from || now.q !== w.q) return;
    const rows = refMatches(refs, w.q);
    const at = atMenu && atMenu.from === w.from ? Math.min(atMenu.at, Math.max(0, rows.length - 1)) : 0;
    atMenu = { ...w, rows, at };
    paintAt();
  };

  const paintAt = () => {
    const m = atMenu;
    if (!m) return;
    atEl.hidden = false;
    if (!m.rows.length) {
      atEl.replaceChildren(el("div", "turn-at-none", m.q ? `Nothing here matches “${m.q}”` : "No plans, reviews, charts, PRs or other sessions for this worktree"));
      host.box.removeAttribute("aria-activedescendant");
      return;
    }
    atEl.replaceChildren(
      el("div", "turn-at-h", "↑↓ pick · ↵ or ⇥ add · esc"),
      ...m.rows.map((r, i) => {
        const row = el("div", `turn-at-row${i === m.at ? " on" : ""}`);
        row.id = `turn-at-${i}`;
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", String(i === m.at));
        row.dataset.k = `turn-at:${r.kind}:${r.id}`;
        const kind = el("span", "turn-at-kind", REF_KINDS[r.kind] ?? r.kind);
        kind.dataset.kind = r.kind;
        row.append(kind, el("span", "turn-at-t", r.title));
        if (r.detail) row.append(el("span", "turn-at-d", r.detail));
        row.addEventListener("click", () => takeAt(i));
        return row;
      }),
    );
    host.box.setAttribute("aria-controls", "turn-at");
    host.box.setAttribute("aria-activedescendant", `turn-at-${m.at}`);
    atEl.querySelector(".on")?.scrollIntoView({ block: "nearest" });
  };

  const takeAt = (i: number) => {
    const m = atMenu;
    const r = m?.rows[i];
    if (!m || !r) return;
    const box = host.box;
    const caret = box.selectionStart ?? box.value.length;
    const after = dropAt(box.value, m.from, caret);
    closeAt();
    box.value = after.value;
    box.dispatchEvent(new Event("input"));
    box.setSelectionRange(after.caret, after.caret);
    if (!chips.some((c) => c.k === "ref" && c.r.kind === r.kind && c.r.id === r.id)) addChip({ id: `c${serial++}`, k: "ref", r });
    box.focus();
  };

  const atKeyDown = (e: KeyboardEvent): boolean => {
    const m = atMenu;
    if (!m || e.isComposing || e.metaKey || e.ctrlKey || e.altKey) return false;
    const n = m.rows.length;
    if ((e.key === "ArrowDown" || e.key === "ArrowUp") && n) {
      m.at = (m.at + (e.key === "ArrowDown" ? 1 : n - 1)) % n;
      paintAt();
    } else if ((e.key === "Enter" || e.key === "Tab") && !e.shiftKey && n) takeAt(m.at);
    else if (e.key === "Escape") closeAt();
    else return false;
    e.preventDefault();
    return true;
  };

  // ---- the five-hour usage, in the status line ----

  const usageFromLimits = async (mine: string) => {
    const v = await invoke("chat_usage").catch(() => null);
    const kept = usageOf.get(mine);
    if (kept?.live) return;
    usageOf.set(mine, { u: usageOfLimits(v), live: false });
    if (mine === surface) host.dock();
  };

  const drawUsage = (): Node[] => {
    const u = usageOf.get(surface)?.u;
    const r = u ? usageParts(u, Date.now() / 1000) : null;
    if (!u || !r) return [];
    const at = new Date(u.resets * 1000).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
    return [piePart(r.pct / 100, `${r.pct}%`, `Five-hour usage: ${r.pct}% used, resets in ${r.left} (at ${at})`, u.pct >= USAGE_WARN)];
  };

  const say = (m: string) => {
    toast.textContent = m;
    toast.hidden = false;
    window.clearTimeout(toastTimer);
    toastTimer = window.setTimeout(() => (toast.hidden = true), 3000);
  };

  const addPaths = async (paths: string[], overrideName?: string) => {
    if (!paths.length) return;
    const mine = surface;
    type ReadImage =
      | { kind: "image"; name: string; media_type: string; size: number; data: string }
      | { kind: "video"; name: string; path: string; size: number; duration_s?: number | null; width?: number | null; height?: number | null }
      | { kind: "error"; name: string; error: string };
    const results = await invoke<ReadImage[]>("chat_read_images", { paths }).catch((err) => {
      say(`Couldn't read media: ${err}`);
      return null;
    });
    if (!results || mine !== surface) return;
    let added = 0;
    let capWarned = false;
    for (const r of results) {
      if (r.kind === "error") {
        say(`${r.name ? `${r.name}: ` : ""}${r.error}`);
        continue;
      }
      if (r.kind === "video") {
        if (!chips.some((c) => c.k === "video" && c.path === r.path)) {
          chips = [
            ...chips,
            {
              id: `c${serial++}`,
              k: "video",
              path: r.path,
              name: r.name,
              size: r.size,
              duration_s: r.duration_s ?? undefined,
              width: r.width ?? undefined,
              height: r.height ?? undefined,
            },
          ];
          added++;
        }
        continue;
      }
      if (imgs.length >= IMAGES_MAX) {
        if (!capWarned) {
          say(`At most ${IMAGES_MAX} images go with one message`);
          capWarned = true;
        }
        continue;
      }
      imgs = [...imgs, { id: `i${serial++}`, name: overrideName || r.name || "pasted-image.png", media_type: r.media_type, size: r.size, data: r.data }];
      added++;
    }
    if (added) drawChips();
  };

  const insertBoxText = (text: string) => {
    const start = host.box.selectionStart ?? host.box.value.length;
    const end = host.box.selectionEnd ?? start;
    host.box.value = host.box.value.slice(0, start) + text + host.box.value.slice(end);
    const caret = start + text.length;
    host.box.setSelectionRange(caret, caret);
    host.box.dispatchEvent(new Event("input"));
  };

  const pasteClip = async (allowText: boolean, preferImage = false) => {
    type Clip = { kind: "files"; paths: string[] } | { kind: "image"; path: string } | { kind: "text"; text: string } | { kind: "empty" };
    const mine = surface;
    const c = await invoke<Clip>("clip_read", { preferImage }).catch((err) => {
      say(`Couldn't read the clipboard: ${err}`);
      return null;
    });
    if (!c || mine !== surface) return;
    if (c.kind === "image") {
      await addPaths([c.path], "pasted-image.png");
      host.box.focus();
    } else if (c.kind === "files") {
      await addPaths(c.paths);
      host.box.focus();
    } else if (c.kind === "text" && allowText) {
      insertBoxText(c.text);
      host.box.focus();
    }
  };

  const addFiles = async (files: File[]) => {
    const mine = surface;
    for (const f of files) {
      const why = imageWhyNot(f.type, f.size, imgs.length);
      if (why) {
        say(`${f.name ? `${f.name}: ` : ""}${why}`);
        continue;
      }
      const url = await new Promise<string>((ok, no) => {
        const r = new FileReader();
        r.onload = () => ok(String(r.result));
        r.onerror = () => no(r.error);
        r.readAsDataURL(f);
      }).catch(() => "");
      const data = url.slice(url.indexOf(",") + 1);
      if (!data || mine !== surface) continue;
      imgs = [...imgs, { id: `i${serial++}`, name: f.name || `pasted image.${f.type.split("/")[1]}`, media_type: f.type, size: f.size, data }];
    }
    drawChips();
  };

  const payload = (list: Img[]) => list.map(({ media_type, data, name }) => ({ media_type, data, name }));

  // ---- the stash: Cmd+S keeps the draft; on an empty box it lists them ----

  const stashLoad = (): Stashed[] => stashRead(localStorage.getItem(STASH_KEY));
  const stashSave = (l: Stashed[]) => localStorage.setItem(STASH_KEY, JSON.stringify(l));

  const closeStash = () => {
    stashOpen = false;
    stashEl.hidden = true;
    host.box.removeAttribute("aria-activedescendant");
    host.box.removeAttribute("aria-controls");
  };

  const drawStash = () => {
    const list = stashLoad();
    if (!list.length) return closeStash();
    stashAt = Math.min(stashAt, list.length - 1);
    stashEl.hidden = false;
    stashEl.setAttribute("role", "listbox");
    stashEl.setAttribute("aria-label", "Stashed drafts: Enter brings one back, Delete drops it");
    const now = Date.now();
    stashEl.replaceChildren(
      el("div", "turn-stash-h", "Stashed drafts · ↵ bring back · ⌫ drop · esc"),
      ...list.map((s, i) => {
        const { text, age } = stashLabel(s, now);
        const row = el("div", `turn-stash-row${i === stashAt ? " on" : ""}`);
        row.id = `turn-stash-${i}`;
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", String(i === stashAt));
        row.dataset.k = `turn-stash:${i}`;
        row.append(el("span", "turn-stash-t", text), el("span", "turn-stash-age", age));
        row.addEventListener("mousedown", (e) => {
          e.preventDefault();
          stashAt = i;
          unstash();
        });
        return row;
      }),
    );
    host.box.setAttribute("aria-controls", stashEl.id);
    host.box.setAttribute("aria-activedescendant", `turn-stash-${stashAt}`);
    stashEl.querySelector(".on")?.scrollIntoView({ block: "nearest" });
  };

  const unstash = () => {
    const list = stashLoad();
    const s = list[stashAt];
    closeStash();
    if (!s) return;
    stashSave(list.filter((_, i) => i !== stashAt));
    host.box.value = s.text;
    host.box.dispatchEvent(new Event("input"));
    host.box.focus();
  };

  const stashKeyDown = (e: KeyboardEvent): boolean => {
    const n = stashLoad().length;
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      stashAt = (stashAt + (e.key === "ArrowDown" ? 1 : n - 1)) % n;
      drawStash();
    } else if (e.key === "Enter") unstash();
    else if (e.key === "Escape") closeStash();
    else if (e.key === "Delete" || e.key === "Backspace") {
      stashSave(stashLoad().filter((_, i) => i !== stashAt));
      drawStash();
      if (!stashOpen || stashEl.hidden) say("Dropped the last stashed draft");
    } else return false;
    e.preventDefault();
    return true;
  };

  // ---- steer: Cmd+Enter while a turn runs ----

  const steer = async () => {
    const text = host.box.value;
    if (!text.trim() && !imgs.length && !chips.some((c) => c.k === "video")) return;
    const mine = surface;
    const goingChips = [...chips];
    const goingImgs = [...imgs];
    try {
      await invoke("chat_steer", { surfaceId: mine, text: goingChips.length ? withChips(goingChips, text) : text, sender: null, images: goingImgs.length ? payload(goingImgs) : null });
      if (mine !== surface) return;
      if (host.box.value === text) {
        host.box.value = "";
        host.box.dispatchEvent(new Event("input"));
      }
      chips = chips.filter((c) => !goingChips.includes(c));
      imgs = imgs.filter((i) => !goingImgs.includes(i));
      drawChips();
    } catch (e) {
      if (mine === surface) host.note(`Steer: ${e}`);
    }
  };

  // ---- effort: a pill beside the model's ----

  const drawEffort = (c: Chat) => {
    const now = c.effort;
    const levels = c.efforts.length ? c.efforts : EFFORTS;
    effortSel.replaceChildren(
      ...(now ? [] : [""]).concat(levels).map((v) => {
        const o = el("option", "", effortName(v));
        o.value = v;
        o.selected = v === now;
        if (!v) o.disabled = true;
        return o;
      }),
    );
    effortSel.disabled = c.gone || !surface;
  };

  const setEffort = async (v: string) => {
    const c = host.chat();
    const mine = surface;
    try {
      const r = await invoke<{ request_id?: string } | null>("chat_set", { surfaceId: mine, effort: v });
      // The pill shows the pick; the level holds once claude acknowledges it.
      if (r?.request_id) effortAsk = { from: mine, id: r.request_id, level: v };
      else if (mine === surface) c.effort = v;
    } catch (e) {
      if (mine === surface) {
        host.note(`Effort: ${e}`);
        drawEffort(host.chat());
      }
    }
  };

  const imgChip = (im: Img) => {
    const chip = el("span", "turn-chip image");
    chip.setAttribute("role", "listitem");
    const th = el("img", "turn-thumb");
    th.src = `data:${im.media_type};base64,${im.data}`;
    th.alt = "";
    chip.append(th, el("span", "turn-chip-l", `${im.name} · ${sizeText(im.size)}`));
    chip.title = im.name;
    const x = button("turn-chip-x", "", `turn-chip-x:${im.id}`, "Take this image out of the next message");
    x.setAttribute("aria-label", `Take ${im.name} out of the next message`);
    x.append(icon(X_ICON));
    x.addEventListener("click", () => {
      const at = imgs.indexOf(im);
      imgs = imgs.filter((i) => i !== im);
      drawChips();
      const next = chipsEl.querySelectorAll<HTMLElement>(".turn-chip-x")[Math.min(at, chips.length + imgs.length - 1)];
      (next ?? host.box).focus();
    });
    chip.append(x);
    return chip;
  };

  const drawChips = () => {
    mount();
    chipsEl.hidden = !chips.length && !imgs.length;
    chipsEl.replaceChildren(
      ...imgs.map(imgChip),
      ...chips.map((ch) => {
        const chip = el("span", `turn-chip ${ch.k}`);
        chip.setAttribute("role", "listitem");
        const ico = ch.k === "comment" ? NOTE_ICON : ch.k === "ref" ? AT_ICON : ch.k === "video" ? VIDEO_ICON : BACK_ICON;
        const label = el("span", "turn-chip-l", chipLabel(ch));
        if (ch.k === "video") {
          label.addEventListener("click", (e) => {
            void openMedia(ch.path, "video", e).catch(() =>
              invoke("open_in_finder", { path: ch.path }).catch((err) => say(`Couldn't open video: ${err}`)),
            );
          });
        }
        chip.append(icon(ico), label);
        chip.title = ch.k === "comment" ? ch.c.text : ch.k === "ref" ? ch.r.text : ch.k === "video" ? `${ch.path} (click to preview)` : ch.files.join("\n");
        const x = button("turn-chip-x", "", `turn-chip-x:${ch.id}`, "Take this out of the next message");
        x.setAttribute("aria-label", `Take ${chipLabel(ch)} out of the next message`);
        x.append(icon(X_ICON));
        x.addEventListener("click", () => {
          const at = imgs.length + chips.indexOf(ch);
          chips = chips.filter((c) => c !== ch);
          drawChips();
          // Focus stays among the chips, or goes back to the box.
          const next = chipsEl.querySelectorAll<HTMLElement>(".turn-chip-x")[Math.min(at, imgs.length + chips.length - 1)];
          (next ?? host.box).focus();
        });
        chip.append(x);
        return chip;
      }),
    );
    // The view dims Send while nothing would go; an image counts.
    host.box.dispatchEvent(new Event("chips"));
  };

  const addChip = (ch: Chip) => {
    chips = [...chips, ch];
    drawChips();
  };

  const run = (job: () => Promise<void>) => {
    const go = () => {
      busy++;
      void job().finally(() => {
        busy--;
        waiting.shift()?.();
      });
    };
    if (busy < AT_ONCE) go();
    else waiting.push(go);
  };

  /** Another chat shown: its cards and chips are its own. */
  const here = () => {
    if (host.surface() === surface) return;
    if (surface) {
      chipsOf.set(surface, chips);
      imgsOf.set(surface, imgs);
    }
    surface = host.surface();
    chips = chipsOf.get(surface) ?? [];
    imgs = imgsOf.get(surface) ?? [];
    closeStash();
    closeAt();
    showSugg();
    cards.clear();
    opened.clear();
    waiting.length = 0;
    sel = null;
    sentWith = "";
    sentChips = [];
    quiet = "";
    effortAsk = null;
    drawChips();
  };

  const load = (key: string, s: Snap, card: Card, c: Chat) => {
    const args = diffArgs(c.cwd, s, card.scope, card.commit, c.session);
    if (!args) return;
    const was = card.kept.get(`${card.scope}:${card.commit}`);
    if (was) {
      card.answer = was;
      card.loading = false;
      return;
    }
    card.loading = true;
    card.error = "";
    const want = `${card.scope}:${card.commit}`;
    const mine = surface;
    run(async () => {
      try {
        const a = await invoke<DiffAnswer>("chat_diff", args);
        if (mine !== surface || `${card.scope}:${card.commit}` !== want) return;
        card.answer = a;
        if (card.scope === "turn" && typeof a.reverted === "boolean") card.reverted = a.reverted;
        if (card.scope === "turn" || card.scope === "commit") card.kept.set(want, a);
        if (a.commits?.length) card.commits = a.commits;
      } catch (e) {
        if (mine !== surface) return;
        card.error = String(e);
      }
      card.loading = false;
      host.redraw(key);
    });
  };

  const review = async (key: string, s: Snap, card: Card, cwd: string) => {
    const a = card.answer;
    if (!a || card.reviewing) return;
    const title = reviewTitle(card.scope, s, card.commits.find((c) => c.sha === card.commit));
    card.reviewing = true;
    host.redraw(key);
    try {
      const id = await invoke<string>("chat_review_turn", { cwd, base: a.base, head: a.head, title });
      await openPage(`/review/${id}`, title);
    } catch (e) {
      host.note(`Couldn't open the review: ${e}`);
    }
    card.reviewing = false;
    host.redraw(key);
  };

  /** Why a revert cannot go now, or "". */
  const notNow = (c: Chat): string =>
    c.gone ? "" : c.running ? "Once this turn ends" : c.pending.size ? "Once the waiting card is answered" : "";

  /** Change chat `of`'s chips, shown or not. */
  const chipsFor = (of: string, f: (cs: Chip[]) => Chip[]) => {
    if (of === surface) {
      chips = f(chips);
      drawChips();
    } else chipsOf.set(of, f(chipsOf.get(of) ?? []));
  };

  const revert = async (key: string, s: Snap, card: Card, c: Chat, undo: boolean) => {
    if (card.busy) return;
    const mine = surface;
    card.busy = true;
    card.confirm = "";
    host.redraw(key);
    try {
      const r = await invoke<{ restored: string[]; removed: string[] }>("chat_revert", {
        surfaceId: mine, cwd: c.cwd, session: c.session, turn: s.turn, before: s.before, after: s.after, undo,
      });
      card.reverted = !undo;
      // The turn's own diff is unchanged; what is uncommitted has moved.
      for (const k of [...card.kept.keys()]) if (!k.startsWith("turn:") && !k.startsWith("commit:")) card.kept.delete(k);
      const files = [...r.restored, ...r.removed].sort();
      chipsFor(mine, (cs) => {
        const unsent = cs.find((ch) => ch.k === "revert" && ch.id === `revert:${key}` && !ch.undone);
        // Undone before it was sent: Claude never heard of the revert.
        if (undo && unsent) return cs.filter((ch) => ch !== unsent);
        return [...cs, { id: `revert:${key}`, k: "revert", files, removed: undo ? [] : r.removed, undone: undo }];
      });
    } catch (e) {
      if (mine === surface) host.note(`${undo ? "Undo revert" : "Revert"}: ${e}`);
    }
    if (mine !== surface) return;
    card.busy = false;
    host.redraw(key);
  };

  // ---- a file's lines: pick some, comment on them ----

  const codeIdx = (fp: FilePatch) => fp.lines.slice(0, FILE_LINES).map((l, i) => (isCode(l.t) ? i : -1)).filter((i) => i >= 0);

  const addComment = (key: string, fp: FilePatch) => {
    if (!sel || !sel.text.trim()) return;
    const c = commentOn(fp.path, fp.lines, sel.i, sel.j, sel.text);
    if (!c) return;
    addChip({ id: `c${serial++}`, k: "comment", c });
    sel = null;
    host.redraw(key);
    focusLines(fp.path);
  };

  const focusLines = (path: string) =>
    requestAnimationFrame(() => [...document.querySelectorAll<HTMLElement>(".turn-lines")].find((x) => x.dataset.k === `turn-lines:${path}`)?.focus());

  const fileBody = (key: string, fp: FilePatch): HTMLElement => {
    const pre = el("div", "chat-diff turn-lines");
    pre.tabIndex = 0;
    pre.dataset.k = `turn-lines:${fp.path}`;
    pre.setAttribute("role", "listbox");
    pre.setAttribute("aria-multiselectable", "true");
    pre.setAttribute("aria-label", `${fp.path}: pick lines with the arrows (Shift for more), then Enter to comment`);
    const mine = sel && sel.key === key && sel.path === fp.path ? sel : null;
    const lo = mine ? Math.min(mine.i, mine.j) : -1;
    const hi = mine ? Math.max(mine.i, mine.j) : -1;
    const shown = fp.lines.slice(0, FILE_LINES);
    shown.forEach((l, i) => {
      const cls = l.t === "hunk" ? "d-hunk" : l.t === "meta" ? "d-more" : `d-${l.t}`;
      const row = el("div", `${cls}${i >= lo && i <= hi ? " turn-on" : ""}`, l.t === "hunk" || l.t === "meta" ? l.s : `${l.t === "add" ? "+" : l.t === "del" ? "−" : " "} ${l.s}`);
      if (isCode(l.t)) {
        row.dataset.i = String(i);
        row.setAttribute("role", "option");
        row.setAttribute("aria-selected", String(i >= lo && i <= hi));
        const num = l.n ?? l.o;
        if (num) row.dataset.n = String(num);
      }
      pre.append(row);
      if (mine && i === hi) pre.append(commentBar(key, fp));
    });
    if (fp.lines.length > FILE_LINES) pre.append(el("div", "d-more", `${fp.lines.length - FILE_LINES} more lines: Review in Lookout shows them`));
    // A press picks a line; with Shift it reaches from the line picked.
    pre.addEventListener("mousedown", (e) => {
      const row = (e.target as HTMLElement).closest<HTMLElement>("[data-i]");
      if (!row || !pre.contains(row) || e.button !== 0) return;
      e.preventDefault();
      const i = Number(row.dataset.i);
      sel = e.shiftKey && sel && sel.key === key && sel.path === fp.path ? { ...sel, j: i, commenting: false } : { key, path: fp.path, i, j: i, commenting: false, text: "" };
      host.redraw(key);
      focusLines(fp.path);
    });
    pre.addEventListener("keydown", (e) => {
      if (e.target !== pre || e.metaKey || e.ctrlKey || e.altKey) return;
      const idx = codeIdx(fp);
      if (!idx.length) return;
      const cur = sel && sel.key === key && sel.path === fp.path ? sel : null;
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const from = cur ? cur.j : e.key === "ArrowDown" ? -1 : Infinity;
        const next = e.key === "ArrowDown" ? idx.find((i) => i > from) ?? idx[idx.length - 1] : [...idx].reverse().find((i) => i < from) ?? idx[0];
        sel = e.shiftKey && cur ? { ...cur, j: next, commenting: false } : { key, path: fp.path, i: next, j: next, commenting: false, text: "" };
        host.redraw(key);
        focusLines(fp.path);
      } else if ((e.key === "Enter" || e.key === "c") && cur) {
        e.preventDefault();
        sel = { ...cur, commenting: true };
        host.redraw(key);
      } else if (e.key === "Escape" && cur) {
        // Taken here: the chat's own Escape would stop a running turn.
        e.preventDefault();
        sel = null;
        host.redraw(key);
        focusLines(fp.path);
      }
    });
    return pre;
  };

  const commentBar = (key: string, fp: FilePatch): HTMLElement => {
    const bar = el("div", "turn-cbar");
    const s = sel!;
    const range = commentOn(fp.path, fp.lines, s.i, s.j, "x");
    if (!s.commenting) {
      const b = button("turn-cbtn", "", "turn-comment", "Comment on these lines (Enter)");
      b.append(icon(NOTE_ICON), document.createTextNode(range ? `Comment on line${range.from === range.to ? "" : "s"} ${rangeText(range)}` : "Comment"));
      b.addEventListener("mousedown", (e) => e.stopPropagation());
      b.addEventListener("click", () => {
        sel = { ...s, commenting: true };
        host.redraw(key);
      });
      bar.append(b);
      return bar;
    }
    const f = el("form", "turn-cform");
    f.addEventListener("mousedown", (e) => e.stopPropagation());
    const box = el("textarea", "turn-cin");
    box.rows = 2;
    box.placeholder = "Your comment: it goes with your next message";
    box.setAttribute("aria-label", `Comment on ${fp.path} ${range ? rangeText(range) : ""}`);
    box.dataset.k = "turn-comment-in";
    box.value = s.text;
    box.addEventListener("input", () => sel && (sel.text = box.value));
    box.addEventListener("keydown", (e) => {
      if (e.isComposing) return;
      if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        addComment(key, fp);
      } else if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        if (sel) sel = { ...sel, commenting: false };
        host.redraw(key);
        focusLines(fp.path);
      }
    });
    const add = button("turn-cbtn primary", "Add", "turn-comment-add", "Add it to your next message (Enter)");
    add.type = "submit";
    const no = button("turn-cbtn", "Cancel", "turn-comment-no", "Esc");
    no.addEventListener("click", () => {
      sel = null;
      host.redraw(key);
      focusLines(fp.path);
    });
    f.addEventListener("submit", (e) => {
      e.preventDefault();
      addComment(key, fp);
    });
    f.append(box, add, no);
    bar.append(f);
    requestAnimationFrame(() => box.isConnected && document.activeElement !== box && box.focus());
    return bar;
  };

  // ---- the card ----

  const diffCard = (it: ExtItem, c: Chat): HTMLElement => {
    const s = snapOf(it.evs);
    const none = () => {
      const d = el("div", "chat-ext-none");
      d.hidden = true;
      return d;
    };
    if (!s.before) {
      const note = snapNote(s);
      return note ? el("p", "turn-note", note) : none();
    }
    let card = cards.get(it.key);
    if (!card) {
      card = { scope: "turn", commit: "", answer: null, loading: false, error: "", reviewing: false, commits: [], shown: false, kept: new Map(), reverted: false, confirm: "", busy: false, open: false };
      cards.set(it.key, card);
    }
    const st = card;
    if (!st.answer && !st.loading && !st.error) load(it.key, s, st, c);
    // A turn that changed nothing has no card; nor one still being read the
    // first time. One whose diff failed says so, with a way to try again.
    if (!st.shown && !st.error && (!st.answer || !st.answer.files.length)) return none();
    st.shown = true;

    const box = el("section", `turn-diff${st.reverted ? " reverted" : ""}${st.open ? " open" : ""}`);
    box.setAttribute("aria-label", "Changes");
    const head = el("div", "turn-diff-head");
    const files = st.answer?.files ?? [];
    const bodyId = `turn-diff-body-${it.key}`.replace(/[^A-Za-z0-9_-]/g, "_");
    const toggle = button("turn-diff-toggle", "", "turn-toggle", st.open ? "Hide changed files" : "Show changed files");
    toggle.setAttribute("aria-expanded", String(st.open));
    toggle.setAttribute("aria-controls", bodyId);
    toggle.append(icon(DIFF_ICON), el("span", "turn-diff-t", st.answer ? statLine(files) : st.loading ? "Reading the changes…" : "Changes"));
    toggle.addEventListener("click", () => {
      st.open = !st.open;
      if (!st.open && sel?.key === it.key) sel = null;
      host.redraw(it.key);
    });
    head.append(toggle);
    if (st.reverted) head.append(el("span", "turn-tag", "Reverted"));

    const pick = el("select", "turn-pick");
    pick.dataset.k = "turn-scope";
    pick.setAttribute("aria-label", "Show changes from");
    for (const sc of SCOPES) {
      const o = el("option", "", sc.label);
      o.value = sc.id;
      o.title = sc.title;
      o.selected = sc.id === st.scope;
      pick.append(o);
    }
    pick.addEventListener("change", () => {
      st.scope = pick.value as Scope;
      if (st.scope === "commit" && !st.commit) st.commit = st.commits[0]?.sha ?? "";
      st.answer = null;
      st.error = "";
      st.confirm = "";
      st.open = true;
      if (sel?.key === it.key) sel = null;
      load(it.key, s, st, c);
      host.redraw(it.key);
    });
    head.append(pick);
    if (st.scope === "commit") {
      const cm = el("select", "turn-pick turn-commit");
      cm.dataset.k = "turn-commit";
      cm.setAttribute("aria-label", "Which commit");
      for (const k of st.commits) {
        const o = el("option", "", `${k.sha.slice(0, 7)} ${k.subject}`.slice(0, 72));
        o.value = k.sha;
        o.selected = k.sha === st.commit;
        cm.append(o);
      }
      cm.disabled = !st.commits.length;
      cm.addEventListener("change", () => {
        st.commit = cm.value;
        st.answer = null;
        st.open = true;
        if (sel?.key === it.key) sel = null;
        load(it.key, s, st, c);
        host.redraw(it.key);
      });
      head.append(cm);
    }
    const rv = button("turn-review", "", "turn-review", "Open these changes as a lookout review beside the chat");
    rv.append(icon(LOOK_ICON), document.createTextNode(st.reviewing ? "Opening…" : "Review in Lookout"));
    rv.disabled = !st.answer || !files.length || st.reviewing;
    rv.addEventListener("click", () => void review(it.key, s, st, c.cwd));
    head.append(rv);
    // Revert works on the turn's own files: offered on the turn's scope.
    if (st.scope === "turn" && s.after && files.length && c.cwd) {
      const why = notNow(c);
      const back = button("turn-review turn-revert", "", st.reverted ? "turn-undo" : "turn-revert");
      back.append(icon(BACK_ICON), document.createTextNode(st.busy ? (st.reverted ? "Undoing…" : "Reverting…") : st.reverted ? "Undo revert" : "Revert"));
      back.title = why || (st.reverted ? "Put this turn's changes back" : "Put this turn's files back as they were before it");
      back.disabled = !!why || st.busy;
      back.addEventListener("click", () => {
        if (notNow(c)) return host.redraw(it.key);
        st.confirm = st.reverted ? "undo" : "revert";
        host.redraw(it.key);
      });
      head.append(back);
      // The reason it is off, said on the card, not only on hover.
      if (why) {
        const said = el("span", "turn-revert-why", c.running ? "Revert waits for this turn to end" : "Revert waits for the card's answer");
        said.id = `turn-why-${it.key}`.replace(/[^A-Za-z0-9_-]/g, "_");
        back.setAttribute("aria-describedby", said.id);
        head.append(said);
      }
    }
    box.append(head);

    if (st.confirm && st.scope === "turn") {
      const undo = st.confirm === "undo";
      const names = files.map((f) => f.path);
      const ask = el("div", "turn-confirm");
      ask.setAttribute("role", "group");
      ask.setAttribute("aria-label", undo ? "Undo the revert?" : "Revert this turn's files?");
      ask.append(
        el("p", "turn-confirm-t", undo
          ? `Undo the revert? These ${names.length} file${names.length === 1 ? "" : "s"} go back to how this turn left them:`
          : `Revert ${names.length} file${names.length === 1 ? "" : "s"} to how ${names.length === 1 ? "it was" : "they were"} before this turn? ${names.length === 1 ? "It is" : "They are"} written on disk now; Undo revert puts ${names.length === 1 ? "it" : "them"} back.`),
      );
      const list = el("ul", "turn-confirm-files");
      for (const n of names) list.append(el("li", "", n));
      ask.append(list);
      const go = button("turn-cbtn primary", undo ? "Undo revert" : "Revert files", "turn-confirm-go");
      const no = button("turn-cbtn", "Cancel", "turn-confirm-no", "Esc");
      go.disabled = !!notNow(c);
      go.addEventListener("click", () => (notNow(c) ? host.redraw(it.key) : void revert(it.key, s, st, c, undo)));
      const cancel = () => {
        st.confirm = "";
        host.redraw(it.key);
        requestAnimationFrame(() => [...document.querySelectorAll<HTMLElement>(".turn-revert")].find((x) => x.closest("section") && x.isConnected)?.focus());
      };
      no.addEventListener("click", cancel);
      ask.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          cancel();
        }
      });
      ask.append(el("div", "turn-confirm-btns"));
      ask.lastElementChild!.append(go, no);
      box.append(ask);
      requestAnimationFrame(() => go.isConnected && !ask.contains(document.activeElement) && go.focus());
    }

    if (st.error) {
      const p = el("p", "turn-note bad", `Couldn't read the changes: ${st.error} `);
      const again = button("turn-again", "Try again", "turn-again");
      again.addEventListener("click", () => {
        st.error = "";
        load(it.key, s, st, c);
        host.redraw(it.key);
      });
      p.append(again);
      box.append(p);
    } else if (st.open) {
      if (st.loading && !st.answer) {
        const note = el("p", "turn-note", "Reading the changes…");
        note.id = bodyId;
        box.append(note);
      } else if (st.answer && !files.length) {
        const note = el("p", "turn-note", "No changes here.");
        note.id = bodyId;
        box.append(note);
      } else if (st.answer) {
        const stats = new Map(files.map((f) => [f.path, f]));
        const list = el("div", "turn-files");
        list.id = bodyId;
        for (const fp of parsePatch(st.answer.patch)) {
          const f = stats.get(fp.path);
          const ok = `${it.key}\n${fp.path}`;
          const d = el("details", "turn-file");
          d.open = opened.has(ok);
          const sum = el("summary");
          sum.dataset.k = `turn-file:${fp.path}`;
          sum.append(el("span", "turn-path", fp.from ? `${fp.from} → ${fp.path}` : fp.path));
          if (fp.binary || f?.binary) sum.append(el("span", "turn-n", "binary"));
          else if (f) sum.append(el("span", "turn-n add", `+${f.add}`), el("span", "turn-n del", `−${f.del}`));
          d.append(sum);
          if (d.open) d.append(fileBody(it.key, fp));
          d.addEventListener("toggle", () => {
            if (d.open) {
              opened.add(ok);
              if (d.children.length === 1) d.append(fileBody(it.key, fp));
            } else {
              opened.delete(ok);
              if (sel && sel.key === it.key && sel.path === fp.path) sel = null;
            }
          });
          list.append(d);
        }
        box.append(list);
        if (st.answer.cut) box.append(el("p", "turn-note", "The diff is cut here: Review in Lookout shows all of it."));
      }
    }
    return box;
  };

  // ---- visual replies ----

  const visualWord = (v: Visual) => (v.state === "drawing" ? "drawing" : v.state === "refused" ? "not drawn" : "");

  /** The card for a show call: the visual in a sandboxed frame from the
   *  app's regattavisual: scheme (its own CSP: scripts, no network), with
   *  its source a toggle away and a way to open it full size. */
  function visualCard(t: Tool): HTMLElement | null {
    const v = visualOf(t);
    if (!v) return null;
    const sig = `${v.state === "refused"}\n${v.why}\n${v.title}\n${v.html.length}`;
    const had = visuals.get(t.key);
    if (had && had.sig === sig) {
      had.word.textContent = visualWord(v);
      had.el.classList.toggle("drawing", v.state === "drawing");
      // Drawn now: it can be kept.
      const keep = had.el.querySelector<HTMLButtonElement>(".turn-visual-keep");
      if (keep) keep.disabled = v.state !== "shown" || !v.html;
      return had.el;
    }
    const card = el("figure", `turn-visual${v.state === "drawing" ? " drawing" : ""}${v.state === "refused" ? " refused" : ""}`);
    const head = el("figcaption", "turn-visual-head");
    const word = el("span", "turn-visual-st", visualWord(v));
    const srcBtn = button("turn-review turn-visual-src-btn", "Source", `vis-src:${t.key}`, "Show the HTML Claude sent");
    srcBtn.setAttribute("aria-pressed", "false");
    const fullBtn = button("turn-review turn-visual-full", "Full size", `vis-full:${t.key}`, "Open the visual full size in the side column");
    const keepBtn = button("turn-review turn-visual-keep", "Keep as chart", `vis-keep:${t.key}`, "Make it a chartroom chart: comments, versions, and the studio");
    head.append(icon(VISUAL_ICON), el("span", "turn-visual-title", v.title), word, keepBtn, srcBtn, fullBtn);
    const body = el("div", "turn-visual-body");
    const foot = el("div", "turn-visual-foot");
    card.append(head, body, foot);
    const vc: VisCard = { sig, el: card, word, body, frame: null, src: null, srcBtn, fullBtn, url: "", h: had?.h ?? v.height, source: had?.source ?? false, put: () => {}, again: false };
    if (visuals.size >= VISUALS_KEPT) for (const [k, x] of visuals) if (!x.el.isConnected) visuals.delete(k);
    visuals.set(t.key, vc);
    fullBtn.disabled = true;
    srcBtn.disabled = !v.html;
    if (v.state === "refused") body.append(el("p", "turn-visual-why", v.why));
    else {
      const f = el("iframe", "turn-visual-frame");
      // Scripts run, but the page has an origin of its own: it cannot
      // reach the app, and its CSP keeps it off the network.
      f.setAttribute("sandbox", "allow-scripts");
      f.setAttribute("referrerpolicy", "no-referrer");
      f.title = v.title;
      f.style.height = `${vc.h}px`;
      vc.frame = f;
      body.append(f);
      // convertFileSrc encodes its argument whole: "." joins the id and
      // the tab's name, as encoding leaves it.
      vc.put = () =>
        void invoke<string>("chat_visual_put", { html: v.html }).then(
          (id) => {
            vc.url = convertFileSrc(`${id}.${visualSlug(v.title)}`, "regattavisual");
            f.src = vc.url;
            fullBtn.disabled = false;
          },
          (e) => {
            f.remove();
            vc.frame = null;
            body.prepend(el("p", "turn-visual-why", `Not drawn: ${String(e)}`));
          },
        );
      vc.put();
    }
    const showSource = () => {
      srcBtn.setAttribute("aria-pressed", String(vc.source));
      srcBtn.textContent = vc.source ? "Visual" : "Source";
      if (vc.source && !vc.src) {
        vc.src = el("pre", "turn-visual-code", v.html);
        body.append(vc.src);
      }
      if (vc.src) vc.src.hidden = !vc.source;
      // Hidden, not removed: the frame keeps its page.
      if (vc.frame) vc.frame.hidden = vc.source;
    };
    srcBtn.addEventListener("click", () => {
      vc.source = !vc.source;
      showSource();
    });
    // The tab has no card behind it to put the HTML again, so it is put
    // now (the same HTML is the same id) and the tab opens on a kept page.
    fullBtn.addEventListener("click", () => {
      if (!vc.url) return;
      void invoke<string>("chat_visual_put", { html: v.html }).then(
        () => {
          if (!openVisual(vc.url, v.title || "Visual")) host.note("Open the Dock to see the visual full size");
        },
        (e) => host.note(`The visual could not open: ${String(e)}`),
      );
    });
    if (vc.source) showSource();
    keepWire(t.key, v, keepBtn, foot);
    return card;
  }

  /** Keep as chart: ask the kind and the title in the card, then the app
   *  makes the chart (chart_keep) and its card draws under the visual. */
  function keepWire(key: string, v: Visual, keepBtn: HTMLButtonElement, foot: HTMLElement): void {
    const showKept = (id: string) => {
      keepBtn.hidden = true;
      const line = el("p", "turn-keep-done", `Kept as chart ${id}`);
      const chart = host.chartCard(id, key);
      foot.replaceChildren(line, ...(chart ? [chart] : []));
    };
    const had = kept.get(key);
    if (had) return showKept(had);
    keepBtn.disabled = v.state !== "shown" || !v.html;
    let keeping = false;
    keepBtn.addEventListener("click", () => {
      if (keeping || foot.querySelector(".turn-keep")) return;
      const form = el("form", "turn-keep");
      const kind = el("select", "turn-keep-kind");
      kind.dataset.k = "vis-keep-kind";
      kind.setAttribute("aria-label", "The chart's kind");
      for (const [val, label] of [["ux", "A UI choice"], ["arch", "Architecture"], ["domain", "A domain model"]]) {
        const o = el("option", "", label);
        o.value = val;
        kind.append(o);
      }
      const title = el("input", "turn-keep-title");
      title.dataset.k = "vis-keep-title";
      title.setAttribute("aria-label", "The chart's title");
      title.value = v.title;
      title.placeholder = "Title";
      const go = button("turn-cbtn primary", "Keep", "vis-keep-go");
      go.type = "submit";
      const no = button("turn-cbtn", "Cancel", "vis-keep-no", "Esc");
      const say = el("span", "turn-keep-say");
      const cancel = () => {
        // A keep in flight finishes first: its answer draws here.
        if (keeping) return;
        form.remove();
        keepBtn.focus();
      };
      no.addEventListener("click", cancel);
      form.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          cancel();
        }
      });
      form.addEventListener("submit", (e) => {
        e.preventDefault();
        const t = title.value.trim();
        if (!t) {
          say.textContent = "Give it a title.";
          title.focus();
          return;
        }
        if (keeping) return;
        const c = host.chat();
        keeping = true;
        keepBtn.disabled = true;
        go.disabled = no.disabled = true;
        say.textContent = "Making the chart…";
        void invoke<{ id: string }>("chart_keep", { cwd: c.cwd, html: v.html, title: t, kind: kind.value, session: c.session }).then(
          (r) => {
            keeping = false;
            kept.set(key, r.id);
            showKept(r.id);
          },
          (err) => {
            keeping = false;
            keepBtn.disabled = false;
            go.disabled = no.disabled = false;
            say.textContent = `Not kept: ${String(err)}`;
          },
        );
      });
      form.append(kind, title, go, no, say);
      foot.append(form);
      title.focus();
      title.select();
    });
  }

  // ---- the studio's news: the Send to Claude chip ----

  /** The news's identity: a new comment makes a new chip after a dismiss. */
  const newsSig = (n: ChartNews | null) => (n ? `${n.total}\n${n.charts.map((x) => `${x.id}:${x.count}`).join(",")}` : "");

  /** The chip above the composer, while the chat is settled and the
   *  person said something in the studio that no session heard yet. Send
   *  claims it and sends it as the person's turn; nothing runs otherwise. */
  function newsChip(c: Chat): Node[] {
    const sf = host.surface();
    if (!sf || !c.cwd) return [];
    let st = news.get(sf);
    if (!st || st.cwd !== c.cwd) {
      st = { surface: sf, cwd: c.cwd, tick: -1, n: null, dismissed: "", sending: false, asking: false, unsent: "" };
      news.set(sf, st);
    }
    if (st.unsent) return [unsentChip(st)];
    if (!settled(c)) return [];
    if (st.tick !== newsTick && !st.asking) {
      const s = st;
      const tick = newsTick;
      s.asking = true;
      void invoke<ChartNews>("chat_chart_news", { cwd: c.cwd })
        .then(
          (n) => (s.n = n),
          () => (s.n = null),
        )
        .finally(() => {
          s.tick = tick;
          s.asking = false;
          host.dock();
        });
    }
    const line = chartNewsLine(st.n);
    if (!line || newsSig(st.n) === st.dismissed) return [];
    const s = st;
    const chip = el("div", "chat-q chat-news");
    chip.setAttribute("role", "status");
    const t = el("span", "chat-q-t", line);
    t.title = s.n?.text ?? line;
    const go = el("button", "chat-q-send", s.sending ? "Sending…" : "Send to Claude");
    go.type = "button";
    go.dataset.k = "news-send";
    go.disabled = s.sending;
    go.title = "Send what you wrote in the studio to Claude now, as your message";
    go.addEventListener("click", () => void sendNews(s));
    const x = el("button", "chat-q-x");
    x.type = "button";
    x.dataset.k = "news-x";
    x.title = "Not now: the chip comes back when there is more";
    x.setAttribute("aria-label", x.title);
    x.append(icon("M3 3l6 6M9 3 3 9"));
    x.addEventListener("click", () => {
      s.dismissed = newsSig(s.n);
      host.dock();
    });
    chip.append(icon(CHART_ICON), t, go, x);
    return [chip];
  }

  /** Claimed words a send dropped while another chat showed: back in
   *  their own chat, to put in the composer. */
  function unsentChip(s: NewsState): HTMLElement {
    const chip = el("div", "chat-q chat-news");
    chip.setAttribute("role", "status");
    const t = el("span", "chat-q-t", "Not sent: what you wrote in the studio");
    t.title = s.unsent;
    const put = el("button", "chat-q-send", "Put in composer");
    put.type = "button";
    put.dataset.k = "news-unsent";
    put.title = "Put the studio's words in the composer, to edit and send";
    put.addEventListener("click", () => {
      const text = s.unsent;
      s.unsent = "";
      host.draft(text);
      host.dock();
    });
    chip.append(icon(CHART_ICON), t, put);
    return chip;
  }

  async function sendNews(s: NewsState): Promise<void> {
    if (s.sending) return;
    s.sending = true;
    host.dock();
    let text = "";
    try {
      const r = await invoke<ChartNews & { claimed: boolean }>("chat_chart_send", { cwd: s.cwd });
      if (!r.total || !r.text) {
        host.note("Nothing new from the studio to send.");
        return;
      }
      text = r.text;
      await host.say(s.surface, text);
    } catch (e) {
      // Claimed but not sent: the words are the person's, so they land
      // in the composer rather than being lost.
      // Another chat shown meanwhile: its composer is not where they go;
      // the words stay in the studio's threads either way.
      if (text && host.surface() === s.surface) {
        host.draft(text);
        host.note(`Not sent (${String(e)}): what you wrote in the studio is in the composer.`);
      } else if (text) {
        // Another chat shows: the words wait in theirs, as a chip.
        s.unsent = text;
        host.note(`Not sent: ${String(e)}. What you wrote in the studio waits in that chat.`);
      } else host.note(`Not sent: ${String(e)}`);
    } finally {
      s.sending = false;
      s.n = null;
      s.tick = -1;
      host.dock();
    }
  }

  return {
    agentTab(t, c) {
      here();
      // A subagent's live transcript, in the Sheet beside the chat: crew's
      // /agent page, as a board row opens it. Its lane's "Open as tab".
      const path = agentPath(c.session, c.tasks, t);
      if (!path) return null;
      // The call's own description, as the board's row names it; a task's
      // description changes as it runs.
      const title = String(t.input.description || t.task?.description || "Subagent").slice(0, 80);
      return () => void openPage(path, title);
    },
    toolCard(t) {
      here();
      return visualCard(t);
    },
    standalone(it) {
      return it.k === "tool" && !!visualOf(it);
    },
    line(l, c) {
      here();
      if (l.op === "hello") {
        drawEffort(c);
        if (!usageOf.has(surface)) {
          usageOf.set(surface, { u: null, live: false });
          void usageFromLimits(surface);
        }
      }
      if (l.op === "event") {
        const e = (l as { event: { kind: string; text?: unknown; info?: unknown } }).event;
        if (e.kind === "effort") drawEffort(c);
        else if (e.kind === "suggestion" && typeof e.text === "string") setSugg(c.running ? "" : e.text.trim());
        else if ((e.kind === "sent" || e.kind === "queued") && suggOf.has(surface)) setSugg("");
        else if (e.kind === "rate_limit") {
          const u = usageOfEvent(e.info);
          // A replayed event whose reset has passed says nothing about now.
          if (u && u.resets > Date.now() / 1000) {
            usageOf.set(surface, { u, live: true });
            host.dock();
          }
        }
      }
      if (effortAsk && l.op === "event") {
        const e = (l as { event: { kind: string; request_id?: unknown; ok?: unknown; error?: unknown } }).event;
        if (e.kind === "control_ack" && e.request_id === effortAsk.id) {
          const ask = effortAsk;
          effortAsk = null;
          if (ask.from === surface) {
            if (e.ok === true) c.effort = ask.level;
            else host.note(`Effort: claude did not take it${e.error ? ` (${e.error})` : ""}`);
            drawEffort(c);
          }
        }
      }
      // A turn starts or ends, a card comes or goes: Revert follows.
      const now = notNow(c);
      if (now !== quiet) {
        quiet = now;
        for (const [k, st] of cards) if (st.shown && st.scope === "turn") host.redraw(k);
      }
      // The chips went with this message: they leave the composer.
      if (sentWith && l.op === "event") {
        const e = (l as { event: { kind: string; text?: unknown } }).event;
        if ((e.kind === "sent" || e.kind === "queued") && e.text === sentWith) {
          sentWith = "";
          chips = chips.filter((ch) => !sentChips.includes(ch));
          sentChips = [];
          drawChips();
        }
      }
    },
    draw(it, c) {
      here();
      mount();
      if (it.kind === "checkpoint") return diffCard(it, c);
      const d = el("div", "chat-ext-none");
      d.hidden = true;
      return d;
    },
    compose(text) {
      here();
      if (!chips.length) return text;
      sentWith = withChips(chips, text);
      sentChips = [...chips];
      return sentWith;
    },
    key(e) {
      here();
      if (atMenu && atKeyDown(e)) return true;
      if (stashOpen && stashKeyDown(e)) return true;
      const sugg = suggOf.get(surface) ?? "";
      const sk = suggestKey(e, host.box.value === "", !!sugg && !host.chat().running);
      if (sk) {
        e.preventDefault();
        if (sk === "take") {
          host.box.value = sugg;
          host.box.dispatchEvent(new Event("input"));
          host.box.setSelectionRange(sugg.length, sugg.length);
        }
        setSugg("");
        return true;
      }
      if (stashKey(e)) {
        e.preventDefault();
        const text = host.box.value;
        if (text.trim()) {
          stashSave(stashPush(stashLoad(), text, Date.now()));
          host.box.value = "";
          host.box.dispatchEvent(new Event("input"));
          say("Draft stashed: ⌘S on an empty box brings it back");
        } else if (stashLoad().length) {
          stashOpen = true;
          stashAt = 0;
          drawStash();
        } else say("Nothing stashed: ⌘S keeps the draft you are writing");
        return true;
      }
      const k = steerKey(e, host.chat().running && !host.chat().gone);
      if (k === "steer") {
        e.preventDefault();
        void steer();
        return true;
      }
      if (k === "send") {
        e.preventDefault();
        host.box.form?.requestSubmit();
        return true;
      }
      return false;
    },
    attachments() {
      here();
      going = imgs.length ? { from: surface, imgs: [...imgs] } : null;
      return going ? { images: payload(going.imgs) } : null;
    },
    sent() {
      // Only what went leaves: an image added meanwhile waits for the next.
      const g = going;
      going = null;
      if (!g) return;
      if (g.from === surface) {
        imgs = imgs.filter((i) => !g.imgs.includes(i));
        drawChips();
      } else imgsOf.set(g.from, (imgsOf.get(g.from) ?? []).filter((i) => !g.imgs.includes(i)));
    },
    pills(c) {
      here();
      mount();
      drawEffort(c);
      return [effortSel, attachBtn];
    },
    hint(c) {
      if (c.running && !c.gone) return "⌘↵ steer · ";
      return suggOf.get(surface) && host.box.value === "" ? "⇥ take the suggestion · esc drop it · " : "";
    },
    status() {
      here();
      return drawUsage();
    },
    dockParts(c) {
      return newsChip(c);
    },
    user(it) {
      const out: Node[] = [];
      if (it.steer) out.push(el("span", "turn-steered", "Steered into the running turn"));
      if (it.images?.length) out.push(el("span", "turn-imgs-line", imagesLine(it.images)));
      return out;
    },
  };
}
