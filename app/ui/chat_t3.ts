// chat-t3's extras in the chat view, through chat.ts's ChatExt seam: the
// diff card under each turn that changed files, its picker (the turn,
// uncommitted, the branch, one commit) and Review in lookout; comments on
// a diff's lines, which wait in the composer as chips and go with the next
// message; and Revert (with Undo) of a turn's files. The state is
// chat_t3_model.ts; the git work is chat_t3_app.rs's.
import { invoke } from "@tauri-apps/api/core";
import { openPage } from "./panelinks";
import type { ChatExt, ChatHost } from "./chat";
import type { Chat, ExtItem } from "./chat_model";
import {
  chipLabel, commentOn, diffArgs, parsePatch, rangeText, reviewTitle, snapNote, snapOf, statLine, withChips, FILE_LINES, SCOPES,
  type Chip, type Commit, type DiffAnswer, type FilePatch, type Scope, type Snap,
} from "./chat_t3_model";
import "./chat_t3.css";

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
};

/** Lines picked in one file of one card, from i to j (either order). */
type Sel = { key: string; path: string; i: number; j: number; commenting: boolean; text: string };

/** Diffs asked of the app at once, at most: a long chat's replay draws a
 *  card per turn. */
const AT_ONCE = 2;

const isCode = (t: string) => t === "add" || t === "del" || t === "ctx";

export function chatT3(host: ChatHost): ChatExt {
  const cards = new Map<string, Card>();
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
  const chipsEl = el("div", "t3-chips");
  chipsEl.setAttribute("role", "list");
  chipsEl.setAttribute("aria-label", "Goes with your next message");
  chipsEl.hidden = true;

  /** The chips sit in the composer, above the box. */
  const mount = () => {
    const row = host.box.parentElement;
    if (row && !chipsEl.isConnected) row.parentElement?.insertBefore(chipsEl, row);
  };

  const drawChips = () => {
    mount();
    chipsEl.hidden = !chips.length;
    chipsEl.replaceChildren(
      ...chips.map((ch) => {
        const chip = el("span", `t3-chip ${ch.k}`);
        chip.setAttribute("role", "listitem");
        chip.append(icon(ch.k === "comment" ? NOTE_ICON : BACK_ICON), el("span", "t3-chip-l", chipLabel(ch)));
        chip.title = ch.k === "comment" ? ch.c.text : ch.files.join("\n");
        const x = button("t3-chip-x", "", `t3-chip-x:${ch.id}`, "Take this out of the next message");
        x.setAttribute("aria-label", `Take ${chipLabel(ch)} out of the next message`);
        x.append(icon(X_ICON));
        x.addEventListener("click", () => {
          const at = chips.indexOf(ch);
          chips = chips.filter((c) => c !== ch);
          drawChips();
          // Focus stays among the chips, or goes back to the box.
          const next = chipsEl.querySelectorAll<HTMLElement>(".t3-chip-x")[Math.min(at, chips.length - 1)];
          (next ?? host.box).focus();
        });
        chip.append(x);
        return chip;
      }),
    );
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
    if (surface) chipsOf.set(surface, chips);
    surface = host.surface();
    chips = chipsOf.get(surface) ?? [];
    cards.clear();
    opened.clear();
    waiting.length = 0;
    sel = null;
    sentWith = "";
    sentChips = [];
    quiet = "";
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
    requestAnimationFrame(() => [...document.querySelectorAll<HTMLElement>(".t3-lines")].find((x) => x.dataset.k === `t3-lines:${path}`)?.focus());

  const fileBody = (key: string, fp: FilePatch): HTMLElement => {
    const pre = el("div", "chat-diff t3-lines");
    pre.tabIndex = 0;
    pre.dataset.k = `t3-lines:${fp.path}`;
    pre.setAttribute("role", "listbox");
    pre.setAttribute("aria-multiselectable", "true");
    pre.setAttribute("aria-label", `${fp.path}: pick lines with the arrows (Shift for more), then Enter to comment`);
    const mine = sel && sel.key === key && sel.path === fp.path ? sel : null;
    const lo = mine ? Math.min(mine.i, mine.j) : -1;
    const hi = mine ? Math.max(mine.i, mine.j) : -1;
    const shown = fp.lines.slice(0, FILE_LINES);
    shown.forEach((l, i) => {
      const cls = l.t === "hunk" ? "d-hunk" : l.t === "meta" ? "d-more" : `d-${l.t}`;
      const row = el("div", `${cls}${i >= lo && i <= hi ? " t3-on" : ""}`, l.t === "hunk" || l.t === "meta" ? l.s : `${l.t === "add" ? "+" : l.t === "del" ? "−" : " "} ${l.s}`);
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
    if (fp.lines.length > FILE_LINES) pre.append(el("div", "d-more", `${fp.lines.length - FILE_LINES} more lines: Review in lookout shows them`));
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
    const bar = el("div", "t3-cbar");
    const s = sel!;
    const range = commentOn(fp.path, fp.lines, s.i, s.j, "x");
    if (!s.commenting) {
      const b = button("t3-cbtn", "", "t3-comment", "Comment on these lines (Enter)");
      b.append(icon(NOTE_ICON), document.createTextNode(range ? `Comment on line${range.from === range.to ? "" : "s"} ${rangeText(range)}` : "Comment"));
      b.addEventListener("mousedown", (e) => e.stopPropagation());
      b.addEventListener("click", () => {
        sel = { ...s, commenting: true };
        host.redraw(key);
      });
      bar.append(b);
      return bar;
    }
    const f = el("form", "t3-cform");
    f.addEventListener("mousedown", (e) => e.stopPropagation());
    const box = el("textarea", "t3-cin");
    box.rows = 2;
    box.placeholder = "Your comment: it goes with your next message";
    box.setAttribute("aria-label", `Comment on ${fp.path} ${range ? rangeText(range) : ""}`);
    box.dataset.k = "t3-comment-in";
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
    const add = button("t3-cbtn primary", "Add", "t3-comment-add", "Add it to your next message (Enter)");
    add.type = "submit";
    const no = button("t3-cbtn", "Cancel", "t3-comment-no", "Esc");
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
      return note ? el("p", "t3-note", note) : none();
    }
    let card = cards.get(it.key);
    if (!card) {
      card = { scope: "turn", commit: "", answer: null, loading: false, error: "", reviewing: false, commits: [], shown: false, kept: new Map(), reverted: false, confirm: "", busy: false };
      cards.set(it.key, card);
    }
    const st = card;
    if (!st.answer && !st.loading && !st.error) load(it.key, s, st, c);
    // A turn that changed nothing has no card; nor one still being read the
    // first time. One whose diff failed says so, with a way to try again.
    if (!st.shown && !st.error && (!st.answer || !st.answer.files.length)) return none();
    st.shown = true;

    const box = el("section", `t3-diff${st.reverted ? " reverted" : ""}`);
    box.setAttribute("aria-label", "Changes");
    const head = el("div", "t3-diff-head");
    const files = st.answer?.files ?? [];
    head.append(icon(DIFF_ICON), el("span", "t3-diff-t", st.answer ? statLine(files) : st.loading ? "Reading the changes…" : "Changes"));
    if (st.reverted) head.append(el("span", "t3-tag", "Reverted"));

    const pick = el("select", "t3-pick");
    pick.dataset.k = "t3-scope";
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
      if (sel?.key === it.key) sel = null;
      load(it.key, s, st, c);
      host.redraw(it.key);
    });
    head.append(pick);
    if (st.scope === "commit") {
      const cm = el("select", "t3-pick t3-commit");
      cm.dataset.k = "t3-commit";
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
        if (sel?.key === it.key) sel = null;
        load(it.key, s, st, c);
        host.redraw(it.key);
      });
      head.append(cm);
    }
    const rv = button("t3-review", "", "t3-review", "Open these changes as a lookout review beside the chat");
    rv.append(icon(LOOK_ICON), document.createTextNode(st.reviewing ? "Opening…" : "Review in lookout"));
    rv.disabled = !st.answer || !files.length || st.reviewing;
    rv.addEventListener("click", () => void review(it.key, s, st, c.cwd));
    head.append(rv);
    // Revert works on the turn's own files: offered on the turn's scope.
    if (st.scope === "turn" && s.after && files.length && c.cwd) {
      const why = notNow(c);
      const back = button("t3-review t3-revert", "", st.reverted ? "t3-undo" : "t3-revert");
      back.append(icon(BACK_ICON), document.createTextNode(st.busy ? (st.reverted ? "Undoing…" : "Reverting…") : st.reverted ? "Undo revert" : "Revert"));
      back.title = why || (st.reverted ? "Put this turn's changes back" : "Put this turn's files back as they were before it");
      back.disabled = !!why || st.busy;
      back.addEventListener("click", () => {
        if (notNow(c)) return host.redraw(it.key);
        st.confirm = st.reverted ? "undo" : "revert";
        host.redraw(it.key);
      });
      head.append(back);
    }
    box.append(head);

    if (st.confirm && st.scope === "turn") {
      const undo = st.confirm === "undo";
      const names = files.map((f) => f.path);
      const ask = el("div", "t3-confirm");
      ask.setAttribute("role", "group");
      ask.setAttribute("aria-label", undo ? "Undo the revert?" : "Revert this turn's files?");
      ask.append(
        el("p", "t3-confirm-t", undo
          ? `Undo the revert? These ${names.length} file${names.length === 1 ? "" : "s"} go back to how this turn left them:`
          : `Revert ${names.length} file${names.length === 1 ? "" : "s"} to how ${names.length === 1 ? "it was" : "they were"} before this turn? ${names.length === 1 ? "It is" : "They are"} written on disk now; Undo revert puts ${names.length === 1 ? "it" : "them"} back.`),
      );
      const list = el("ul", "t3-confirm-files");
      for (const n of names) list.append(el("li", "", n));
      ask.append(list);
      const go = button("t3-cbtn primary", undo ? "Undo revert" : "Revert files", "t3-confirm-go");
      const no = button("t3-cbtn", "Cancel", "t3-confirm-no", "Esc");
      go.disabled = !!notNow(c);
      go.addEventListener("click", () => (notNow(c) ? host.redraw(it.key) : void revert(it.key, s, st, c, undo)));
      const cancel = () => {
        st.confirm = "";
        host.redraw(it.key);
        requestAnimationFrame(() => [...document.querySelectorAll<HTMLElement>(".t3-revert")].find((x) => x.closest("section") && x.isConnected)?.focus());
      };
      no.addEventListener("click", cancel);
      ask.addEventListener("keydown", (e) => {
        if (e.key === "Escape") {
          e.preventDefault();
          e.stopPropagation();
          cancel();
        }
      });
      ask.append(el("div", "t3-confirm-btns"));
      ask.lastElementChild!.append(go, no);
      box.append(ask);
      requestAnimationFrame(() => go.isConnected && !ask.contains(document.activeElement) && go.focus());
    }

    if (st.error) {
      const p = el("p", "t3-note bad", `Couldn't read the changes: ${st.error} `);
      const again = button("t3-again", "Try again", "t3-again");
      again.addEventListener("click", () => {
        st.error = "";
        load(it.key, s, st, c);
        host.redraw(it.key);
      });
      p.append(again);
      box.append(p);
    } else if (st.loading && !st.answer) box.append(el("p", "t3-note", "Reading the changes…"));
    else if (st.answer && !files.length) box.append(el("p", "t3-note", "No changes here."));
    else if (st.answer) {
      const stats = new Map(files.map((f) => [f.path, f]));
      const list = el("div", "t3-files");
      for (const fp of parsePatch(st.answer.patch)) {
        const f = stats.get(fp.path);
        const ok = `${it.key}\n${fp.path}`;
        const d = el("details", "t3-file");
        d.open = opened.has(ok);
        const sum = el("summary");
        sum.dataset.k = `t3-file:${fp.path}`;
        sum.append(el("span", "t3-path", fp.from ? `${fp.from} → ${fp.path}` : fp.path));
        if (fp.binary || f?.binary) sum.append(el("span", "t3-n", "binary"));
        else if (f) sum.append(el("span", "t3-n add", `+${f.add}`), el("span", "t3-n del", `−${f.del}`));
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
      if (st.answer.cut) box.append(el("p", "t3-note", "The diff is cut here: Review in lookout shows all of it."));
    }
    return box;
  };

  return {
    line(l, c) {
      here();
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
  };
}
