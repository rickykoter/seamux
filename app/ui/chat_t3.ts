// chat-t3's extras in the chat view, through chat.ts's ChatExt seam. This
// increment: the diff card under each turn that changed files, its picker
// (the turn, uncommitted, the branch, one commit) and Review in lookout.
// The state is chat_t3_model.ts; the git work is chat_t3_app.rs's.
import { invoke } from "@tauri-apps/api/core";
import { openPage } from "./panelinks";
import type { ChatExt, ChatHost } from "./chat";
import type { Chat, ExtItem } from "./chat_model";
import {
  diffArgs, parsePatch, reviewTitle, snapNote, snapOf, statLine, FILE_LINES, SCOPES,
  type Commit, type DiffAnswer, type Scope, type Snap,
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

/** Two files, one over the other, with a plus and a minus. */
const DIFF_ICON = "M2.5 1.5h5l2 2v7h-7zM4.5 5h3M6 3.5v3M4.5 8.5h3";
/** A lens over lines: lookout. */
const LOOK_ICON = "M5 2a3 3 0 1 1 0 6 3 3 0 0 1 0-6zM7.2 7.2 10 10";

/** One diff card's state, kept across redraws. */
type Card = {
  scope: Scope; commit: string; answer: DiffAnswer | null; loading: boolean; error: string; reviewing: boolean; commits: Commit[];
  /** The card has been on screen: it stays while a scope loads. */
  shown: boolean;
  /** Answers that do not move (the turn's, a commit's), by scope and commit. */
  kept: Map<string, DiffAnswer>;
};

/** Diffs asked of the app at once, at most: a long chat's replay draws a
 *  card per turn. */
const AT_ONCE = 2;

export function chatT3(host: ChatHost): ChatExt {
  const cards = new Map<string, Card>();
  /** Files the person opened, as "entry key\npath". */
  const opened = new Set<string>();
  let surface = "";
  let busy = 0;
  const waiting: (() => void)[] = [];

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

  /** Another chat shown: its cards are its own. */
  const here = () => {
    if (host.surface() !== surface) {
      surface = host.surface();
      cards.clear();
      opened.clear();
      waiting.length = 0;
    }
  };

  const load = (key: string, s: Snap, card: Card, cwd: string) => {
    const args = diffArgs(cwd, s, card.scope, card.commit);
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
      card = { scope: "turn", commit: "", answer: null, loading: false, error: "", reviewing: false, commits: [], shown: false, kept: new Map() };
      cards.set(it.key, card);
    }
    const st = card;
    if (!st.answer && !st.loading && !st.error) load(it.key, s, st, c.cwd);
    // A turn that changed nothing has no card; nor one still being read the
    // first time. One whose diff failed says so, with a way to try again.
    if (!st.shown && !st.error && (!st.answer || !st.answer.files.length)) return none();
    st.shown = true;

    const box = el("section", "t3-diff");
    box.setAttribute("aria-label", "Changes");
    const head = el("div", "t3-diff-head");
    const files = st.answer?.files ?? [];
    head.append(icon(DIFF_ICON), el("span", "t3-diff-t", st.answer ? statLine(files) : st.loading ? "Reading the changes…" : "Changes"));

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
      load(it.key, s, st, c.cwd);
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
        load(it.key, s, st, c.cwd);
        host.redraw(it.key);
      });
      head.append(cm);
    }
    const rv = el("button", "t3-review");
    rv.type = "button";
    rv.dataset.k = "t3-review";
    rv.append(icon(LOOK_ICON), document.createTextNode(st.reviewing ? "Opening…" : "Review in lookout"));
    rv.title = "Open these changes as a lookout review beside the chat";
    rv.disabled = !st.answer || !files.length || st.reviewing;
    rv.addEventListener("click", () => void review(it.key, s, st, c.cwd));
    head.append(rv);
    box.append(head);

    if (st.error) {
      const p = el("p", "t3-note bad", `Couldn't read the changes: ${st.error} `);
      const again = el("button", "t3-again", "Try again");
      again.type = "button";
      again.dataset.k = "t3-again";
      again.addEventListener("click", () => {
        st.error = "";
        load(it.key, s, st, c.cwd);
        host.redraw(it.key);
      });
      p.append(again);
      box.append(p);
    }
    else if (st.loading && !st.answer) box.append(el("p", "t3-note", "Reading the changes…"));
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
        const body = () => {
          const pre = el("div", "chat-diff t3-lines");
          for (const l of fp.lines.slice(0, FILE_LINES)) {
            const cls = l.t === "hunk" ? "d-hunk" : l.t === "meta" ? "d-more" : `d-${l.t}`;
            pre.append(el("div", cls, l.t === "hunk" || l.t === "meta" ? l.s : `${l.t === "add" ? "+" : l.t === "del" ? "−" : " "} ${l.s}`));
          }
          if (fp.lines.length > FILE_LINES) pre.append(el("div", "d-more", `${fp.lines.length - FILE_LINES} more lines: Review in lookout shows them`));
          return pre;
        };
        if (d.open) d.append(body());
        d.addEventListener("toggle", () => {
          if (d.open) {
            opened.add(ok);
            if (d.children.length === 1) d.append(body());
          } else opened.delete(ok);
        });
        list.append(d);
      }
      box.append(list);
      if (st.answer.cut) box.append(el("p", "t3-note", "The diff is cut here: Review in lookout shows all of it."));
    }
    return box;
  };

  return {
    line() {
      here();
    },
    draw(it, c) {
      here();
      if (it.kind === "checkpoint") return diffCard(it, c);
      const d = el("div", "chat-ext-none");
      d.hidden = true;
      return d;
    },
  };
}
