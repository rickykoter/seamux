// The composer's @ menu: a file finder over this chat's worktree, every repo
// or the whole Mac, with a look at the picked file beside it, and below the
// files this worktree's plans, reviews, charts, PRs and the other sessions.
// A file goes into the sentence as @path (Claude Code reads it, lines and
// all); a plan or a PR becomes a chip, as before. What to list is
// chat_files_model.ts's; the search is chat_files_app.rs's.
import { follow, invoke, transport } from "./chat_transport";
import type { ChatHost } from "./chat";
import { atQuery, dropAt, refMatches, REF_KINDS, sizeText, type Ref } from "./chat_turns_model";
import {
  addPicked, claudeFiles, countText, FILE_SCOPES, fileIcon, intoDir, isPath, mention, PICKED_KEY, putAt, readPicked, runs, sections, STATUS, wider, wordOf,
  type FileAnswer, type FileHit, type Lines, type Row, type Run, type Scope, type Section,
} from "./chat_files_model";
import "./chat_files.css";

const SVG = "http://www.w3.org/2000/svg";
const ICONS: Record<ReturnType<typeof fileIcon>, string> = {
  dir: "M1.5 3h3l1 1.2h5v5.3h-9z",
  code: "M4 3.5 1.5 6 4 8.5M8 3.5 10.5 6 8 8.5",
  doc: "M3 1.5h6v9H3zM4.8 4h2.4M4.8 6h2.4M4.8 8h1.4",
  data: "M4.5 2C3 2 3.5 5 2 6c1.5 1 1 4 2.5 4M7.5 2C9 2 8.5 5 10 6c-1.5 1-1 4-2.5 4",
  image: "M1.5 2.5h9v7h-9zM1.5 8l3-3 2.5 2.5L8.5 6l2 2M8 4.2h.01",
  file: "M3 1.5h4l2 2v7H3zM7 1.5v2h2",
};
/** How long the list of plans and PRs is kept before it is asked for again. */
const REFS_FOR_MS = 30_000;
/** How long a search may run before the menu says it is looking. */
const SLOW_MS = 180;
/** How long a row must be the picked one before its file is looked at. */
const PEEK_MS = 70;
/** How long a look is kept, and how many. */
const PEEK_FOR_MS = 15_000;
const PEEKS_KEPT = 40;
/** The menu is this wide before the look fits beside the list; a narrower
 *  one has it below, in a window at least this tall. */
const PEEK_BESIDE = 620;
const PEEK_BELOW = 620;

type Peek =
  | { kind: "text"; from: number; lines: string[]; size: number }
  | { kind: "image"; size: number; data: string }
  | { kind: "dir"; names: [string, boolean][]; more: number }
  | { kind: "binary" | "away"; size: number };

type Menu = {
  from: number; q: string; lines: Lines | null; scope: Scope;
  files: FileAnswer | null; refs: Ref[]; widened: boolean;
  /** The rows across the sections, and the picked one: -1 for none yet. */
  rows: Row[]; at: number;
  /** A search for what is typed now is still out. */
  busy: boolean; error: string;
  /** The rows are for what is typed now, with more to come (the Mac's). */
  part: boolean;
};

function el<K extends keyof HTMLElementTagNameMap>(tag: K, cls = "", text?: string): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

function icon(d: string, cls: string): SVGSVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", "0 0 12 12");
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", `chat-ico ${cls}`);
  const p = document.createElementNS(SVG, "path");
  p.setAttribute("d", d);
  svg.append(p);
  return svg;
}

const marked = (into: HTMLElement, list: Run[]) => {
  for (const r of list) into.append(r.hit ? el("mark", "", r.s) : r.s);
  return into;
};

export type AtMenu = {
  /** The menu's element, for the composer to place. */
  el: HTMLElement;
  /** The box changed: open, follow or close. */
  input(): void;
  /** A key while the menu is open: true when the menu took it. */
  key(e: KeyboardEvent): boolean;
  close(): void;
  /** The message went or another chat shows: an @ closed with Escape is no
   *  longer the one being typed. */
  forget(): void;
};

export function atMenu(host: ChatHost, addRef: (r: Ref) => void, say: (m: string) => void): AtMenu {
  const root = el("div", "at-menu");
  root.hidden = true;
  const list = el("div", "at-list");
  list.id = "at-list";
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", "Files, plans, reviews, charts, PRs and sessions");
  const look = el("div", "at-look");
  look.setAttribute("aria-hidden", "true");
  const head = el("div", "at-head");
  const foot = el("div", "at-foot");
  const said = el("div", "at-said");
  said.setAttribute("role", "status");
  const body = el("div", "at-body");
  body.append(list, look);
  root.append(head, body, foot, said);

  let m: Menu | null = null;
  /** The newest search: an older one's answer is dropped. */
  let turn = 0;
  let slow = 0;
  /** Enter or Tab pressed before its search answered: done once it has. */
  let after: "" | "take" | "more" | "tab" = "";
  /** An @ word closed with Escape stays closed while it is typed on. */
  let dropped = -1;
  const refsOf = new Map<string, { at: number; refs: Promise<Ref[]> }>();
  const peeks = new Map<string, { at: number; peek: Promise<Peek> }>();
  let peekLater = 0;
  let peekFor = "";

  const app = () => transport().kind === "app";
  const word = () => {
    const box = host.box;
    if (document.activeElement !== box) return null;
    return atQuery(box.value, box.selectionStart ?? box.value.length);
  };

  const close = () => {
    turn++;
    after = "";
    window.clearTimeout(slow);
    window.clearTimeout(peekLater);
    peekFor = "";
    if (!m) return;
    m = null;
    list.setAttribute("aria-busy", "false");
    root.hidden = true;
    list.replaceChildren();
    look.replaceChildren();
    said.textContent = "";
    host.box.removeAttribute("aria-activedescendant");
    host.box.removeAttribute("aria-controls");
  };

  const refsFor = (cwd: string): Promise<Ref[]> => {
    const kept = refsOf.get(cwd);
    if (kept && Date.now() - kept.at < REFS_FOR_MS) return kept.refs;
    const refs = invoke<Ref[]>("chat_refs", { cwd }).catch((e) => {
      say(`@ list: ${e}`);
      refsOf.delete(cwd);
      return [] as Ref[];
    });
    refsOf.set(cwd, { at: Date.now(), refs });
    return refs;
  };

  const picked = () => readPicked(localStorage.getItem(PICKED_KEY));

  const input = () => {
    const w = word();
    if (!w || w.from !== dropped) dropped = -1;
    // A shell command's @ is the command's.
    if (!w || !host.chat().cwd || host.cmd() || dropped === w.from) return close();
    const { q, lines } = wordOf(w.q);
    const same = m && m.from === w.from ? m : null;
    m = {
      from: w.from, q, lines, scope: same?.scope ?? "worktree",
      files: same?.files ?? null, refs: same?.refs ?? [], widened: same?.widened ?? false,
      rows: same?.rows ?? [], at: same?.at ?? 0, busy: false, error: "", part: false,
    };
    // Only the lines moved: the same files, another place in them.
    if (same && same.q === q && !same.busy) {
      paintFoot();
      paintLook();
      return;
    }
    void search();
  };

  const search = async () => {
    const now = m;
    const cwd = host.chat().cwd;
    if (!now || !cwd) return;
    const mine = ++turn;
    const { q, scope } = now;
    now.busy = true;
    now.part = false;
    now.error = "";
    list.setAttribute("aria-busy", "true");
    window.clearTimeout(slow);
    slow = window.setTimeout(() => m?.busy && paint(), SLOW_MS);
    const near = { picked: picked()[cwd] ?? [], claude: claudeFiles(host.chat().items as never[]) };
    const ask = (s: Scope) => invoke<FileAnswer>("chat_files", { cwd, q, scope: s, ...near });
    const show = (files: FileAnswer | null, refs: Ref[], widened: boolean, busy: boolean, error = "") => {
      if (mine !== turn || !m) return false;
      const keep = busy ? undefined : m.rows[m.at];
      const fresh = m.files === null || !m.busy;
      m.files = files;
      m.refs = refs;
      m.widened = widened;
      m.busy = busy;
      m.part = busy;
      list.setAttribute("aria-busy", String(busy));
      m.error = error;
      m.rows = sections(q, scope, files, refMatches(refs, q), widened).flatMap((s) => s.rows);
      // The Mac's answers join the repos' already shown: a row the person
      // moved to stays the picked one.
      const was = !fresh && moved && keep ? m.rows.findIndex((r) => idOf(r) === idOf(keep)) : -1;
      m.at = was >= 0 ? was : widened ? -1 : 0;
      paint();
      return true;
    };
    moved = false;
    try {
      const refs = scope === "worktree" ? refsFor(cwd) : Promise.resolve([] as Ref[]);
      if (scope === "mac" && q && !isPath(q)) {
        // Spotlight takes a second: the repos answer first.
        const some = await ask("repos");
        if (!show(some, [], false, true)) return;
        // Enter pressed before these means the first of them.
        if (after && m?.rows.length) return settle();
      }
      const [files, r] = await Promise.all([ask(scope), refs]);
      if (mine !== turn) return;
      let out = files;
      let widened = false;
      // Nothing here: the other repos may have it.
      if (app() && scope === "worktree" && q.length > 1 && !files.hits.length && !isPath(q)) {
        const all = await ask("repos").catch(() => null);
        if (all?.hits.length) {
          out = all;
          widened = true;
        }
      }
      if (!show(out, r, widened, false)) return;
    } catch (e) {
      // The plans and PRs still answer when the files cannot.
      const refs = scope === "worktree" ? await refsFor(cwd) : [];
      if (!show(null, refs, false, false, String(e instanceof Error ? e.message : e))) return;
    }
    settle();
  };

  /** What Enter or Tab asked for before the answer, done now. */
  const settle = () => {
    const next = after;
    after = "";
    if (!next || !m) return;
    if (!m.rows.length || m.at < 0) {
      if (next === "take") {
        close();
        host.box.form?.requestSubmit();
      }
    } else if (next === "tab") tab();
    else take(m.at, next === "more");
  };

  const idOf = (r: Row) => (r.k === "file" ? r.f.abs : `${r.r.kind}:${r.r.id}`);
  /** The person moved off the first row since the last search. */
  let moved = false;

  // ---- drawing ----

  const paint = () => {
    if (!m) return;
    root.hidden = false;
    root.classList.toggle("busy", m.busy);
    paintHead();
    paintList();
    paintFoot();
    mark();
  };

  const paintHead = () => {
    if (!m) return;
    const parts: Node[] = [];
    if (app()) {
      const seg = el("div", "at-scopes");
      seg.setAttribute("role", "group");
      seg.setAttribute("aria-label", "Where to search");
      for (const s of FILE_SCOPES) {
        const b = el("button", "at-scope", s.name);
        b.type = "button";
        b.tabIndex = -1;
        b.title = s.title;
        b.dataset.k = `at-scope:${s.id}`;
        // A typed path goes where it says, whichever scope is on.
        b.setAttribute("aria-pressed", String(!isPath(m.q) && s.id === m.scope));
        b.addEventListener("click", () => setScope(s.id));
        seg.append(b);
      }
      parts.push(seg);
    }
    parts.push(el("span", "at-count", m.busy && !m.files ? "Looking…" : countText(m.q, m.files)));
    head.replaceChildren(...parts);
  };

  const fileRow = (f: FileHit): Node[] => {
    const { name, dir } = runs(f.path, f.at);
    const base = f.path.slice(f.path.lastIndexOf("/") + 1);
    const ico = fileIcon(base, f.kind);
    const out: Node[] = [icon(ICONS[ico], `at-i ${ico}`), marked(el("span", "at-name"), name)];
    if (f.kind === "dir") (out[1] as HTMLElement).append("/");
    out.push(marked(el("span", "at-dir"), dir));
    if (f.repo) out.push(el("span", "at-tag repo", f.repo));
    if (f.why === "claude") out.push(el("span", "at-tag", "Claude used"));
    if (f.why === "picked") out.push(el("span", "at-tag", "You picked"));
    if (f.ignored) out.push(el("span", "at-tag", "ignored"));
    if (f.status) {
      const s = el("span", `at-st s-${f.status}`, f.status);
      s.title = STATUS[f.status] ?? "Changed";
      out.push(s);
    }
    return out;
  };

  const refRow = (r: Ref): Node[] => {
    const kind = el("span", "at-kind", REF_KINDS[r.kind] ?? r.kind);
    kind.dataset.kind = r.kind;
    return [kind, el("span", "at-name", r.title), el("span", "at-dir", r.detail)];
  };

  const none = (): string => {
    if (!m) return "";
    if (m.busy) return "Looking…";
    if (m.error) return m.error;
    if (isPath(m.q)) return "Nothing here by that name";
    if (!m.q) return "No files, plans, PRs or sessions here yet";
    if (m.scope === "worktree") return app() ? `Nothing matches “${m.q}” in your repos. ⇧⇥ twice searches this Mac` : `Nothing here matches “${m.q}”`;
    return m.scope === "repos" ? `No repo has “${m.q}”. ⇧⇥ searches this Mac` : `Nothing on this Mac matches “${m.q}”`;
  };

  const paintList = () => {
    if (!m) return;
    const secs: Section[] = sections(m.q, m.scope, m.files, refMatches(m.refs, m.q), m.widened);
    const out: Node[] = [];
    let i = 0;
    for (const s of secs) {
      const g = el("div", "at-sec");
      g.setAttribute("role", "group");
      g.setAttribute("aria-label", s.title);
      const h = el("div", "at-h", s.title);
      h.setAttribute("aria-hidden", "true");
      g.append(h);
      for (const r of s.rows) {
        const n = i++;
        const row = el("div", "at-row");
        row.id = `at-${n}`;
        row.setAttribute("role", "option");
        row.dataset.k = `at:${idOf(r)}`;
        row.title = r.k === "file" ? r.f.abs : r.r.title;
        row.append(...(r.k === "file" ? fileRow(r.f) : refRow(r.r)));
        // Moved, not just under a resting pointer as the list scrolls.
        row.addEventListener("mousemove", () => m && m.at !== n && go(n, false));
        row.addEventListener("click", (e) => (e.altKey ? openHit(n) : take(n, e.metaKey || e.ctrlKey)));
        g.append(row);
      }
      if (s.more) g.append(el("div", "at-more", `${s.more.toLocaleString("en-US")} more: type on to narrow them`));
      out.push(g);
    }
    if (!out.length) out.push(el("div", "at-none", none()));
    else if (m.files?.note) out.push(el("div", "at-more", m.files.note));
    list.replaceChildren(...out);
    list.scrollTop = 0;
    said.textContent = m.busy ? "" : m.rows.length ? `${m.rows.length} listed` : none();
  };

  const paintFoot = () => {
    if (!m) return;
    const r = m.rows[m.at] ?? m.rows[0];
    const file = r?.k === "file" ? r.f : null;
    const keys: [string, string][] = [];
    if (r) keys.push(m.at < 0 ? ["⇥", "take the first"] : ["↵", m.lines && file?.kind === "file" ? `add lines ${m.lines.from}${m.lines.to > m.lines.from ? `–${m.lines.to}` : ""}` : "add"]);
    if (r && opens(r) && m.at >= 0) keys.push(["⇥", "open folder"]);
    if (file && m.at >= 0) keys.push(["⌘↵", "add and pick another"]);
    if (file && m.at >= 0 && app()) keys.push(["⌥↵", file.kind === "dir" ? "show in Finder" : "open"]);
    if (app() && !isPath(m.q)) keys.push(["⇧⇥", m.scope === "mac" ? "this worktree" : "search wider"]);
    keys.push(["esc", "close"]);
    const tip = file?.kind === "file" && !m.lines && m.at >= 0 ? "name:12-40 adds lines" : !m.q && app() ? "~/ or ../ goes to any folder" : "";
    foot.replaceChildren(...keys.map(([k, what]) => {
      const s = el("span", "at-key");
      s.append(el("kbd", "", k), what);
      return s;
    }), ...(tip ? [el("span", "at-tip", tip)] : []));
  };

  /** The picked row, marked and in view, with its look. */
  const mark = (scroll = true) => {
    if (!m) return;
    list.querySelectorAll<HTMLElement>(".at-row").forEach((r, i) => {
      r.classList.toggle("on", i === m!.at);
      r.setAttribute("aria-selected", String(i === m!.at));
    });
    host.box.setAttribute("aria-controls", list.id);
    if (m.at >= 0 && m.rows.length) host.box.setAttribute("aria-activedescendant", `at-${m.at}`);
    else host.box.removeAttribute("aria-activedescendant");
    if (scroll && m.at > 0) list.querySelector(".on")?.scrollIntoView({ block: "nearest" });
    if (scroll && m.at === 0) list.scrollTop = 0;
    paintLook();
  };

  const go = (i: number, scroll = true) => {
    if (!m) return;
    m.at = i;
    moved = true;
    mark(scroll);
    paintFoot();
  };

  // ---- the look ----

  const peekOf = (f: FileHit, line: number | null): Promise<Peek> => {
    const key = `${f.abs}\n${line ?? ""}`;
    const kept = peeks.get(key);
    if (kept && Date.now() - kept.at < PEEK_FOR_MS) return kept.peek;
    const peek = invoke<Peek>("chat_file_peek", { cwd: host.chat().cwd, path: f.abs, line });
    peek.catch(() => peeks.delete(key));
    peeks.delete(key);
    peeks.set(key, { at: Date.now(), peek });
    if (peeks.size > PEEKS_KEPT) peeks.delete(peeks.keys().next().value!);
    return peek;
  };

  const paintLook = () => {
    const r = m?.rows[Math.max(0, m.at)];
    const beside = root.clientWidth >= PEEK_BESIDE;
    const fits = beside || window.innerHeight >= PEEK_BELOW;
    root.classList.toggle("looks", fits && !!r);
    root.classList.toggle("beside", beside);
    if (!m || !r || !fits) {
      window.clearTimeout(peekLater);
      peekFor = "";
      look.replaceChildren();
      return;
    }
    if (r.k === "ref") {
      window.clearTimeout(peekLater);
      peekFor = "";
      const h = el("div", "at-look-h");
      h.append(el("b", "", r.r.title));
      look.replaceChildren(h, el("p", "at-look-say", r.r.detail), el("p", "at-look-say", r.r.text));
      return;
    }
    const f = r.f;
    const lines = f.kind === "file" ? m.lines : null;
    const key = `${f.abs}\n${lines?.from ?? ""}-${lines?.to ?? ""}`;
    // Already shown, or on its way: a redraw leaves it be.
    if (key === peekFor) return;
    window.clearTimeout(peekLater);
    peekFor = key;
    peekLater = window.setTimeout(async () => {
      const p = await peekOf(f, lines?.from ?? null).catch((e) => String(e instanceof Error ? e.message : e));
      if (peekFor !== key || !m) return;
      look.replaceChildren(...drawPeek(f, p, lines));
      look.scrollTop = 0;
    }, PEEK_MS);
  };

  const drawPeek = (f: FileHit, p: Peek | string, lines: Lines | null): Node[] => {
    const h = el("div", "at-look-h");
    h.append(el("b", "", f.insert));
    const size = typeof p === "object" && "size" in p ? sizeText(p.size) : "";
    h.append(el("span", "", [f.status ? STATUS[f.status] : "", size].filter(Boolean).join(" · ")));
    if (typeof p === "string") return [h, el("p", "at-look-say", p)];
    if (p.kind === "image") {
      const im = el("img", "at-look-img");
      im.src = p.data;
      im.alt = "";
      return [h, im];
    }
    if (p.kind === "dir") {
      const ul = el("div", "at-look-dir");
      for (const [n, d] of p.names) {
        const one = el("span");
        const ico = fileIcon(n, d ? "dir" : "file");
        one.append(icon(ICONS[ico], `at-i ${ico}`), d ? `${n}/` : n);
        ul.append(one);
      }
      return [h, p.names.length ? ul : el("p", "at-look-say", "An empty folder"), ...(p.more ? [el("p", "at-look-say", `and ${p.more} more`)] : [])];
    }
    if (p.kind === "away") return [h, el("p", "at-look-say", "In iCloud, not on this Mac yet. Claude reading it downloads it.")];
    if (p.kind !== "text") return [h, el("p", "at-look-say", "Not a text file, so there is nothing to show here. Claude still gets its path.")];
    if (!p.lines.length) return [h, el("p", "at-look-say", lines ? `It has no line ${lines.from}` : "An empty file")];
    const pre = el("div", "at-code");
    p.lines.forEach((s, i) => {
      const n = p.from + i;
      const row = el("div", lines && n >= lines.from && n <= lines.to ? "on" : "");
      row.append(el("i", "", String(n)), el("span", "", s || " "));
      pre.append(row);
    });
    return [h, pre];
  };

  // ---- what a pick does ----

  const setBox = (v: { value: string; caret: number }) => {
    const box = host.box;
    box.value = v.value;
    box.focus();
    box.setSelectionRange(v.caret, v.caret);
    box.dispatchEvent(new Event("input"));
  };

  const take = (i: number, more = false) => {
    const now = m;
    const r = now?.rows[i];
    if (!now || !r) return;
    const box = host.box;
    const caret = box.selectionStart ?? box.value.length;
    if (r.k === "ref") {
      close();
      setBox(dropAt(box.value, now.from, caret));
      addRef(r.r);
      return;
    }
    const cwd = host.chat().cwd;
    if (cwd) localStorage.setItem(PICKED_KEY, JSON.stringify(addPicked(picked(), cwd, r.f.abs)));
    const { scope } = now;
    close();
    setBox(putAt(box.value, now.from, caret, mention(r.f.insert, r.f.kind === "file" ? now.lines : null), more));
    // The next pick searches where this one did.
    const next = m as Menu | null;
    if (more && next && scope !== "worktree") {
      next.scope = scope;
      void search();
    }
  };

  /** Whether Tab opens `r`: a folder, unless it is one a guest cannot name. */
  const opens = (r: Row): r is Row & { k: "file" } => r.k === "file" && r.f.kind === "dir" && (app() || !isPath(r.f.insert));

  /** Tab: into a folder, or take what is picked. */
  const tab = () => {
    if (!m) return;
    const i = Math.max(0, m.at);
    const r = m.rows[i];
    if (!r) return;
    if (opens(r)) {
      const box = host.box;
      const to = intoDir(box.value, m.from, box.selectionStart ?? box.value.length, isPath(m.q) && !/^[.~/]/.test(r.f.insert) ? `./${r.f.insert}` : r.f.insert);
      if (to) {
        // A folder named from the chat's own is searched there. A typed path
        // lists the same in every scope, so it leaves the scope be.
        if (!isPath(m.q) && !isPath(r.f.insert)) m.scope = "worktree";
        return setBox(to);
      }
    }
    take(i);
  };

  const openHit = (i: number) => {
    const r = m?.rows[i];
    if (!r || r.k !== "file" || !app()) return;
    const { abs, kind } = r.f;
    const line = m?.lines?.from;
    const go = kind === "dir" ? invoke("open_in_finder", { path: abs })
      : line ? invoke("open_in_editor", { path: abs, line, col: null })
      : follow(`file://${abs.split("/").map(encodeURIComponent).join("/")}`);
    void go.catch((e) => say(`Couldn't open it: ${e}`));
  };

  const setScope = (s: Scope) => {
    if (!m || (m.scope === s && !isPath(m.q))) return;
    m.scope = s;
    host.box.focus();
    void search();
  };

  const key = (e: KeyboardEvent): boolean => {
    if (e.isComposing) return false;
    if (m && host.cmd()) close();
    if (!m) {
      // Enter sends, so the next @ is a new one.
      if (e.key === "Enter" && !e.shiftKey) dropped = -1;
      return false;
    }
    const n = m.rows.length;
    const mod = e.metaKey || e.ctrlKey;
    const enter = e.key === "Enter" && !e.shiftKey;
    if (e.key === "Escape") {
      dropped = m.from;
      close();
    } else if (e.key === "Tab" && e.shiftKey && !mod && !e.altKey && app()) setScope(wider(m.scope));
    else if ((e.key === "ArrowDown" || e.key === "ArrowUp") && !mod && !e.altKey && !e.shiftKey) {
      if (n) go(e.key === "ArrowDown" ? (m.at + 1) % n : (Math.max(m.at, 0) + n - 1) % n);
    } else if ((e.key === "PageDown" || e.key === "PageUp") && n) go(Math.max(0, Math.min(n - 1, m.at + (e.key === "PageDown" ? 8 : -8))));
    else if ((enter || (e.key === "Tab" && !e.shiftKey)) && m.busy && !(m.part && n)) {
      // Typed faster than the search: what it finds is what is meant.
      after = e.key === "Tab" ? "tab" : mod ? "more" : "take";
    } else if (enter && e.altKey && !mod && n && m.at >= 0) openHit(m.at);
    else if (enter && !e.altKey && n && m.at >= 0) take(m.at, mod);
    else if (e.key === "Tab" && !e.shiftKey && !mod && !e.altKey && n) tab();
    else return false;
    e.preventDefault();
    return true;
  };

  // A row or a scope takes a click without the box losing focus first.
  root.addEventListener("mousedown", (e) => e.preventDefault());
  new ResizeObserver(() => m && !root.hidden && paintLook()).observe(root);

  return { el: root, input, key, close, forget: () => void (dropped = -1) };
}
